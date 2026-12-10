// SPDX-License-Identifier: Apache-2.0
/*
 * Host-boot page-cache prewarm helper for Firecracker cohort artifacts
 * (vmlinux, rootfs.ext4, snapshot memory files).
 *
 * Uses Linux 5.14+ madvise(MADV_POPULATE_READ) to synchronously fault every
 * file page into the host page cache, falling back to MADV_WILLNEED plus a
 * volatile page-stride read when running on older kernels or non-Linux hosts.
 *
 * Build:
 *   cc -O2 -Wall -Wextra -Werror packages/sandbox/host/prewarm-cache.c -o packages/sandbox/host/prewarm-cache
 */

#if defined(__linux__)
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#endif

#include <errno.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#ifndef MADV_POPULATE_READ
#define MADV_POPULATE_READ 22
#endif

static double monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0.0;
    }
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1000000.0;
}

static void print_json_escaped(FILE *out, const char *s) {
    fputc('"', out);
    for (const unsigned char *p = (const unsigned char *)s; *p != '\0'; p++) {
        unsigned char c = *p;
        switch (c) {
            case '"':
                fputs("\\\"", out);
                break;
            case '\\':
                fputs("\\\\", out);
                break;
            case '\b':
                fputs("\\b", out);
                break;
            case '\f':
                fputs("\\f", out);
                break;
            case '\n':
                fputs("\\n", out);
                break;
            case '\r':
                fputs("\\r", out);
                break;
            case '\t':
                fputs("\\t", out);
                break;
            default:
                if (c < 0x20u) {
                    fprintf(out, "\\u%04x", (unsigned int)c);
                } else {
                    fputc((int)c, out);
                }
                break;
        }
    }
    fputc('"', out);
}

static int prewarm_one(const char *path, bool first) {
    double start_ms = monotonic_ms();
    int fd = open(path, O_RDONLY);
    if (fd < 0) {
        fprintf(stderr, "prewarm-cache: open(%s) failed: %s\n", path, strerror(errno));
        return -1;
    }

    struct stat st;
    if (fstat(fd, &st) != 0) {
        fprintf(stderr, "prewarm-cache: fstat(%s) failed: %s\n", path, strerror(errno));
        close(fd);
        return -1;
    }
    if (!S_ISREG(st.st_mode)) {
        fprintf(stderr, "prewarm-cache: %s is not a regular file\n", path);
        close(fd);
        return -1;
    }

    uint64_t bytes = st.st_size > 0 ? (uint64_t)st.st_size : 0u;
    const char *mode = "empty";

    if (bytes > 0u) {
        size_t len = (size_t)bytes;
        void *addr = mmap(NULL, len, PROT_READ, MAP_SHARED, fd, 0);
        if (addr == MAP_FAILED) {
            fprintf(stderr, "prewarm-cache: mmap(%s, %llu) failed: %s\n",
                    path, (unsigned long long)bytes, strerror(errno));
            close(fd);
            return -1;
        }

        bool populated = false;
#if defined(__linux__)
        if (madvise(addr, len, MADV_POPULATE_READ) == 0) {
            mode = "madv_populate_read";
            populated = true;
        } else if (errno != EINVAL && errno != ENOSYS && errno != EOPNOTSUPP) {
            int saved = errno;
            (void)munmap(addr, len);
            close(fd);
            fprintf(stderr, "prewarm-cache: madvise(MADV_POPULATE_READ, %s) failed: %s\n",
                    path, strerror(saved));
            return -1;
        }
#endif
        if (!populated) {
            (void)madvise(addr, len, MADV_WILLNEED);
            long ps = sysconf(_SC_PAGESIZE);
            size_t page_size = ps > 0 ? (size_t)ps : 4096u;
            const volatile unsigned char *buf = (const volatile unsigned char *)addr;
            volatile unsigned char sink = 0u;
            for (size_t off = 0u; off < len; off += page_size) {
                sink = (unsigned char)(sink ^ buf[off]);
            }
            sink = (unsigned char)(sink ^ buf[len - 1u]);
            (void)sink;
            mode = "madv_willneed_stride";
        }

        if (munmap(addr, len) != 0) {
            fprintf(stderr, "prewarm-cache: munmap(%s) failed: %s\n", path, strerror(errno));
            close(fd);
            return -1;
        }
    }

    close(fd);
    double elapsed_ms = monotonic_ms() - start_ms;
    if (elapsed_ms < 0.0) {
        elapsed_ms = 0.0;
    }

    if (!first) {
        fputc(',', stdout);
    }
    fputs("{\"path\":", stdout);
    print_json_escaped(stdout, path);
    fprintf(stdout, ",\"bytes\":%llu,\"durationMs\":%.3f,\"mode\":\"%s\"}",
            (unsigned long long)bytes, elapsed_ms, mode);
    return 0;
}

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "Usage: %s <file> [file...]\n", argv[0]);
        return 2;
    }

    fputc('[', stdout);
    int exit_code = 0;
    bool first = true;
    for (int i = 1; i < argc; i++) {
        if (prewarm_one(argv[i], first) == 0) {
            first = false;
        } else {
            exit_code = 1;
        }
    }
    fputs("]\n", stdout);
    return exit_code;
}
