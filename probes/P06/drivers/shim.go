// Go client shim: stdin {token, op, args} lines -> stdout {ok} | {err}. Calls go through the client's typed methods.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"

	"p06/bj"
)

func call(c *bj.Client, op string, raw json.RawMessage) (any, error) {
	dec := func(v any) error { return json.Unmarshal(raw, v) }
	switch op {
	case "create":
		var in bj.CreateInput
		dec(&in)
		return c.Create(in)
	case "snapshot":
		var in bj.SnapshotInput
		dec(&in)
		return c.Snapshot(in)
	case "act":
		var in bj.ActInput
		dec(&in)
		return c.Act(in)
	case "upload":
		var in bj.UploadInput
		dec(&in)
		return c.Upload(in)
	case "handoff":
		var in bj.HandoffInput
		dec(&in)
		return c.Handoff(in)
	case "watch":
		var in bj.WatchInput
		dec(&in)
		return c.Watch(in)
	case "close":
		var in bj.CloseInput
		dec(&in)
		return c.Close(in)
	}
	return nil, &bj.Error{Code: "unknown_op", Message: "client has no " + op}
}

func main() {
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1<<20), 1<<24)
	for sc.Scan() {
		var req struct {
			Token, Op string
			Args      json.RawMessage
		}
		json.Unmarshal(sc.Bytes(), &req)
		c := &bj.Client{Rt: &bj.Rt{URL: os.Args[1], Token: req.Token, Version: bj.Version}}
		out, err := call(c, req.Op, req.Args)
		var be *bj.Error
		var line []byte
		if errors.As(err, &be) {
			line, _ = json.Marshal(map[string]any{"err": map[string]any{"code": be.Code, "retryable": be.Retryable, "message": be.Message}})
		} else if err != nil {
			line, _ = json.Marshal(map[string]any{"err": map[string]any{"code": "client_error", "message": err.Error()}})
		} else {
			line, _ = json.Marshal(map[string]any{"ok": out})
		}
		fmt.Println(string(line))
	}
}
