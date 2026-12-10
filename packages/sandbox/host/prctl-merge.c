// SPDX-License-Identifier: Apache-2.0
/*
 * Tiny static Linux pre-exec wrapper enabling per-process KSM (PR_SET_MEMORY_MERGE)
 * before execvp'ing Firecracker without per-VM Python startup overhead (~30-40 ms saved).
 *
 * Build on Linux x86_64:
 *   gcc -O2 -Wall -Wextra -Werror -static packages/sandbox/host/prctl-merge.c -o prctl-merge
 */

#include <stdio.h>
#include <sys/prctl.h>
#include <unistd.h>

#ifndef PR_SET_MEMORY_MERGE
#define PR_SET_MEMORY_MERGE 67
#endif

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "Usage: %s <program> [args...]\n", argv[0]);
        return 2;
    }
    if (prctl(PR_SET_MEMORY_MERGE, 1, 0, 0, 0) != 0) {
        perror("prctl(PR_SET_MEMORY_MERGE)");
    }
    execvp(argv[1], &argv[1]);
    perror("execvp");
    return 127;
}
