package com.kedu.tago.queue;

import com.kedu.tago.common.exception.ApiException;
import com.kedu.tago.common.exception.ErrorCode;
import com.kedu.tago.queue.dto.QueueResponseDTO;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.HashOperations;
import org.springframework.data.redis.core.SetOperations;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;
import org.springframework.data.redis.core.ZSetOperations;

import java.time.Duration;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/** 대기열 단위 테스트 (외부 Redis 없이 Fail-closed, 멱등성, 입장권 검증 규칙 확인) */
class QueueServiceUnitTest {

    @Test
    @DisplayName("Q-3: Redis 미연결 시 Fail-closed 로 QUEUE_SERVICE_UNAVAILABLE(503) 를 반환한다")
    void failClosedWhenRedisUnavailable() {
        QueueService service = new QueueService(null);

        ApiException ex1 = assertThrows(ApiException.class, () -> service.enterQueue(1L, "user1"));
        assertEquals(ErrorCode.QUEUE_SERVICE_UNAVAILABLE, ex1.getErrorCode());

        ApiException ex2 = assertThrows(ApiException.class, () -> service.checkQueueRank("some-token"));
        assertEquals(ErrorCode.QUEUE_SERVICE_UNAVAILABLE, ex2.getErrorCode());

        ApiException ex3 = assertThrows(ApiException.class,
                () -> new QueuePassService(null).validateAndExtendForHold("some-token", 1L, "user1", 300));
        assertEquals(ErrorCode.QUEUE_SERVICE_UNAVAILABLE, ex3.getErrorCode());
    }

    @Test
    @DisplayName("Q-5: 같은 회원·열차로 재진입하면 기존 유효 토큰을 그대로 반환한다 (멱등성)")
    @SuppressWarnings("unchecked")
    void idempotentEnterQueueReturnsExistingToken() {
        StringRedisTemplate redis = mock(StringRedisTemplate.class);
        ValueOperations<String, String> valueOps = mock(ValueOperations.class);
        ZSetOperations<String, String> zSetOps = mock(ZSetOperations.class);
        HashOperations<String, Object, Object> hashOps = mock(HashOperations.class);

        when(redis.opsForValue()).thenReturn(valueOps);
        when(redis.opsForZSet()).thenReturn(zSetOps);
        when(redis.opsForHash()).thenReturn(hashOps);

        when(valueOps.get("tago:queue:user:10:userA")).thenReturn("existing-token-123");
        when(zSetOps.rank("tago:queue:wait:10", "existing-token-123")).thenReturn(null); // 대기열에는 없고
        when(redis.hasKey("tago:queue:active:10:existing-token-123")).thenReturn(true);   // 입장 상태

        QueueService service = new QueueService(redis);
        QueueResponseDTO resp = service.enterQueue(10L, "userA");

        assertEquals("existing-token-123", resp.getQueueToken());
        assertTrue(resp.getIsAvailable());
        assertEquals(0L, resp.getQueueRank());
        verify(zSetOps, never()).addIfAbsent(anyString(), anyString(), anyDouble()); // 새로 줄 서지 않음
    }

    @Test
    @DisplayName("R001: 대기열 score 는 진입 시각이 아니라 Redis INCR 순번이다 (같은 1ms 동시 진입 시 순번 역전 방지)")
    @SuppressWarnings("unchecked")
    void enterQueueUsesIncrSequenceAsScore() {
        StringRedisTemplate redis = mock(StringRedisTemplate.class);
        ValueOperations<String, String> valueOps = mock(ValueOperations.class);
        ZSetOperations<String, String> zSetOps = mock(ZSetOperations.class);
        HashOperations<String, Object, Object> hashOps = mock(HashOperations.class);
        SetOperations<String, String> setOps = mock(SetOperations.class);

        when(redis.opsForValue()).thenReturn(valueOps);
        when(redis.opsForZSet()).thenReturn(zSetOps);
        when(redis.opsForHash()).thenReturn(hashOps);
        when(redis.opsForSet()).thenReturn(setOps);

        when(valueOps.get("tago:queue:user:10:userA")).thenReturn(null); // 신규 진입
        when(valueOps.setIfAbsent(eq("tago:queue:user:10:userA"), anyString(), any(Duration.class))).thenReturn(true);
        when(valueOps.increment("tago:queue:seq:10")).thenReturn(7L); // 이 운행의 7번째 진입자
        when(zSetOps.rank(eq("tago:queue:wait:10"), anyString())).thenReturn(6L);

        QueueService service = new QueueService(redis);
        QueueResponseDTO resp = service.enterQueue(10L, "userA");

        assertFalse(resp.getIsAvailable(), "진입만으로는 입장하지 않는다");
        verify(valueOps).increment("tago:queue:seq:10");
        verify(zSetOps).addIfAbsent("tago:queue:wait:10", resp.getQueueToken(), 7.0); // score = INCR 순번
    }

    @Test
    @DisplayName("Q-2/Q-5: 존재하지 않거나 만료된 토큰으로 순번 조회 시 QUEUE_TOKEN_INVALID 를 반환한다")
    @SuppressWarnings("unchecked")
    void invalidOrExpiredTokenThrowsOnCheckRank() {
        StringRedisTemplate redis = mock(StringRedisTemplate.class);
        HashOperations<String, Object, Object> hashOps = mock(HashOperations.class);

        when(redis.opsForHash()).thenReturn(hashOps);
        when(hashOps.entries("tago:queue:meta:unknown-token")).thenReturn(Map.of());

        QueueService service = new QueueService(redis);
        ApiException ex = assertThrows(ApiException.class, () -> service.checkQueueRank("unknown-token"));
        assertEquals(ErrorCode.QUEUE_TOKEN_INVALID, ex.getErrorCode());
    }

    @Test
    @DisplayName("Q-1: 선점 시 토큰 누락·불일치·미입장을 각각 정확히 거부하고, 정상이면 입장 시간을 연장한다")
    @SuppressWarnings("unchecked")
    void validateAndExtendRejectsInvalidStates() {
        StringRedisTemplate redis = mock(StringRedisTemplate.class);
        HashOperations<String, Object, Object> hashOps = mock(HashOperations.class);
        when(redis.opsForHash()).thenReturn(hashOps);
        when(hashOps.entries("tago:queue:meta:token-1"))
                .thenReturn(Map.of("memberId", "user1", "scheduleSeq", "1", "lastSeen", "0"));
        QueuePassService service = new QueuePassService(redis);

        // 1. 토큰 누락
        ApiException missingEx = assertThrows(ApiException.class,
                () -> service.validateAndExtendForHold("  ", 1L, "user1", 300));
        assertEquals(ErrorCode.QUEUE_TOKEN_REQUIRED, missingEx.getErrorCode());

        // 2. 소유자 불일치 / 열차 불일치
        assertEquals(ErrorCode.QUEUE_TOKEN_INVALID, assertThrows(ApiException.class,
                () -> service.validateAndExtendForHold("token-1", 1L, "user2", 300)).getErrorCode());
        assertEquals(ErrorCode.QUEUE_TOKEN_INVALID, assertThrows(ApiException.class,
                () -> service.validateAndExtendForHold("token-1", 2L, "user1", 300)).getErrorCode());

        // 3. 미입장 또는 만료 (입장 키 없음)
        when(redis.getExpire("tago:queue:active:1:token-1")).thenReturn(-2L);
        assertEquals(ErrorCode.QUEUE_NOT_ADMITTED, assertThrows(ApiException.class,
                () -> service.validateAndExtendForHold("token-1", 1L, "user1", 300)).getErrorCode());

        // 4. 정상: 남은 100초 < 300초 이므로 300초로 연장
        when(redis.getExpire("tago:queue:active:1:token-1")).thenReturn(100L);
        when(redis.expire(eq("tago:queue:active:1:token-1"), any(Duration.class))).thenReturn(true);
        assertDoesNotThrow(() -> service.validateAndExtendForHold("token-1", 1L, "user1", 300));
        verify(redis).expire("tago:queue:active:1:token-1", Duration.ofSeconds(300));
    }
}
