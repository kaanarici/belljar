#ifndef BELLJAR_INIT_CDP_H
#define BELLJAR_INIT_CDP_H

/*
 * NUL-delimited CDP framing for Chrome's --remote-debugging-pipe (fd 3/4). POSIX-only, so a host harness can
 * exercise it over plain pipes (see packages/sandbox/test/fork-and-hibernate.test.ts).
 */

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "init-json.h"

/* Upper bound for a frame tail to arrive once a drain has started mid-frame. */
#define CDP_FRAME_TAIL_TIMEOUT_MS 5000

static bool write_all(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t *)buf;
    size_t remaining = len;
    while (remaining > 0) {
        ssize_t n = write(fd, p, remaining);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) return false;
        p += (size_t)n;
        remaining -= (size_t)n;
    }
    return true;
}

static int64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000);
}

/*
 * Discards Chrome output and stops on a NUL frame boundary, so the next reader never sees half a frame.
 * Reads whatever is queued; after `soft_ms` it stops at the next boundary even if Chrome keeps writing.
 * `at_boundary` is false when the caller already consumed the head of a frame. Returns false only if a frame
 * tail never arrived (the pipe is then misaligned and must not be bridged).
 */
static bool drain_to_frame_boundary(int from_fd, bool at_boundary, int soft_ms) {
    int flags = fcntl(from_fd, F_GETFL);
    if (flags < 0 || fcntl(from_fd, F_SETFL, flags | O_NONBLOCK) != 0) return at_boundary;
    char buf[8192];
    int64_t soft_deadline = monotonic_ms() + soft_ms;
    int64_t hard_deadline = soft_deadline + CDP_FRAME_TAIL_TIMEOUT_MS;
    for (;;) {
        ssize_t n = read(from_fd, buf, sizeof(buf));
        if (n > 0) {
            at_boundary = buf[n - 1] == '\0';
            int64_t now = monotonic_ms();
            if ((at_boundary && now >= soft_deadline) || now >= hard_deadline) break;
            continue;
        }
        if (n == 0) break;
        if (errno == EINTR) continue;
        if (errno != EAGAIN && errno != EWOULDBLOCK) break;
        if (at_boundary || monotonic_ms() >= hard_deadline) break;
        struct pollfd pfd = { .fd = from_fd, .events = POLLIN };
        (void)poll(&pfd, 1, 50);
    }
    (void)fcntl(from_fd, F_SETFL, flags);
    return at_boundary;
}

/*
 * Writes one CDP command and waits for the reply carrying `probe_id`, skipping every other frame whatever its
 * size (frames longer than the buffer are discarded up to their NUL). On success the pipe is left on a frame
 * boundary, so the bridge can take over without splitting a message.
 */
static bool send_cdp_and_wait_response(
    int to_chrome_fd,
    int from_chrome_fd,
    pid_t chrome_pid,
    int probe_id,
    const char *cmd_json,
    char *resp_out,
    size_t resp_out_len,
    int timeout_ms
) {
    size_t cmd_len = strlen(cmd_json);
    if (cmd_len == 0 || !write_all(to_chrome_fd, cmd_json, cmd_len + 1)) return false;

    int64_t deadline = monotonic_ms() + timeout_ms;
    char buf[16384];
    size_t used = 0;
    bool skipping = false;

    for (;;) {
        int64_t now = monotonic_ms();
        if (now >= deadline) return false;
        int wait_ms = deadline - now > 200 ? 200 : (int)(deadline - now);
        struct pollfd pfd = { .fd = from_chrome_fd, .events = POLLIN };
        int rc = poll(&pfd, 1, wait_ms);
        if (rc < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (rc == 0) {
            if (chrome_pid > 0 && waitpid(chrome_pid, NULL, WNOHANG) == chrome_pid) return false;
            continue;
        }
        if (!(pfd.revents & POLLIN)) return false;
        ssize_t n = read(from_chrome_fd, buf + used, sizeof(buf) - 1 - used);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        used += (size_t)n;

        size_t start = 0;
        for (size_t i = 0; i < used; i++) {
            if (buf[i] != '\0') continue;
            const char *frame = buf + start;
            bool oversized_tail = skipping;
            skipping = false;
            start = i + 1;
            long resp_id = -1;
            if (oversized_tail || !extract_json_int(frame, "id", &resp_id) || resp_id != (long)probe_id) continue;
            if (strstr(frame, "\"result\"") == NULL) return false;
            if (resp_out && resp_out_len > 0) {
                size_t len = i - (size_t)(frame - buf);
                size_t copy_len = len < resp_out_len - 1 ? len : resp_out_len - 1;
                memcpy(resp_out, frame, copy_len);
                resp_out[copy_len] = '\0';
            }
            return start == used || buf[used - 1] == '\0' || drain_to_frame_boundary(from_chrome_fd, false, 0);
        }
        if (start > 0) {
            memmove(buf, buf + start, used - start);
            used -= start;
        }
        if (used + 1 >= sizeof(buf)) {
            skipping = true;
            used = 0;
        }
    }
}

/* Forwards host NDJSON to Chrome as NUL-delimited CDP; `*mid_frame` tracks whether Chrome's input ends mid-frame. */
static bool forward_host_bytes(int to_fd, char *buf, size_t n, bool *mid_frame) {
    if (n == 0) return true;
    for (size_t i = 0; i < n; i++) {
        if (buf[i] == '\n') buf[i] = '\0';
    }
    if (!write_all(to_fd, buf, n)) return false;
    *mid_frame = buf[n - 1] != '\0';
    return true;
}

/* Terminates a host command cut off mid-line, so Chrome rejects the fragment and the next frame starts aligned. */
static bool terminate_partial_host_frame(int to_fd, bool *mid_frame) {
    if (!*mid_frame) return true;
    *mid_frame = false;
    return write_all(to_fd, "", 1);
}

#endif /* BELLJAR_INIT_CDP_H */
