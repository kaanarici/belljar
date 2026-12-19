// SPDX-License-Identifier: Apache-2.0
// P08 timer: run argv N times (fork+exec+wait, stdout discarded) and print p50/p95/max wall ms as JSON.
// usage: timer <n> <cmd> [args...]
package main

import (
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"time"
)

func main() {
	n, _ := strconv.Atoi(os.Args[1])
	var d []float64
	for i := 0; i < n; i++ {
		t0 := time.Now()
		if err := exec.Command(os.Args[2], os.Args[3:]...).Run(); err != nil {
			fmt.Fprintln(os.Stderr, "run failed:", err)
			os.Exit(1)
		}
		d = append(d, float64(time.Since(t0).Microseconds())/1000)
	}
	sort.Float64s(d)
	fmt.Printf(`{"n":%d,"p50_ms":%.2f,"p95_ms":%.2f,"max_ms":%.2f}`+"\n", n, d[n/2], d[(n*95)/100-1], d[n-1])
}
