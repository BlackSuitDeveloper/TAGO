package com.kedu.tago.queue;

import java.time.Duration;

/**
 * 대기열 Redis 키. 키 이름은 여기서만 만든다.
 *
 * tago:queue:wait:{s}           ZSet(token, 진입 순번)  대기열 (score = tago:queue:seq:{s} 의 INCR 값)
 * tago:queue:seq:{s}            = Long (INCR)           운행별 진입 순번 발급기 (만료 없음)
 * tago:queue:active:{s}:{token} = memberId (TTL)        입장 허용 (TTL 이 지나면 자동 퇴장)
 * tago:queue:meta:{token}       Hash(memberId, scheduleSeq, lastSeen)
 * tago:queue:user:{s}:{member}  = token                 회원+열차별 토큰 (멱등 진입)
 * tago:queue:schedules          Set(scheduleSeq)        대기자가 있는 운행 목록 (스케줄러가 돈다)
 */
public final class QueueKeys {

    public static final String WAIT_PREFIX = "tago:queue:wait:";
    public static final String ACTIVE_PREFIX = "tago:queue:active:";
    public static final String META_PREFIX = "tago:queue:meta:";
    public static final String USER_PREFIX = "tago:queue:user:";
    public static final String SCHEDULES = "tago:queue:schedules";
    public static final String SEQ_PREFIX = "tago:queue:seq:";

    /** 메타·회원 매핑 TTL (폴링할 때마다 연장) */
    public static final Duration META_TTL = Duration.ofMinutes(30);

    private QueueKeys() {
    }

    public static String waiting(Object scheduleSeq) {
        return WAIT_PREFIX + scheduleSeq;
    }

    /**
     * 운행별 진입 순번 발급 키 (INCR). 대기열 score 로 쓴다.
     * 만료를 걸지 않는다: 대기자가 남아 있는 동안 키가 사라지면 순번이 1부터 다시 발급돼 새 진입자가 앞으로 끼어든다.
     */
    public static String sequence(Object scheduleSeq) {
        return SEQ_PREFIX + scheduleSeq;
    }

    public static String active(Object scheduleSeq, String token) {
        return ACTIVE_PREFIX + scheduleSeq + ":" + token;
    }

    public static String activePattern(Object scheduleSeq) {
        return ACTIVE_PREFIX + scheduleSeq + ":*";
    }

    public static String meta(String token) {
        return META_PREFIX + token;
    }

    public static String user(Object scheduleSeq, String memberId) {
        return USER_PREFIX + scheduleSeq + ":" + memberId;
    }
}
