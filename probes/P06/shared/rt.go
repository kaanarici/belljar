// Go client runtime shared by both alternatives.
package bj

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
)

type Error struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
}

func (e *Error) Error() string { return fmt.Sprintf("%s: %s", e.Code, e.Message) }

type Rt struct{ URL, Token, Version string }

func (r *Rt) Call(op string, args any, stream bool) (any, error) {
	body, _ := json.Marshal(args)
	req, _ := http.NewRequest("POST", r.URL+"/v1/ops/"+op, bytes.NewReader(body))
	req.Header.Set("authorization", "Bearer "+r.Token)
	req.Header.Set("bj-version", r.Version)
	req.Header.Set("content-type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		var e struct{ Error Error }
		json.NewDecoder(res.Body).Decode(&e)
		return nil, &e.Error
	}
	if !stream {
		var out map[string]any
		return out, json.NewDecoder(res.Body).Decode(&out)
	}
	out := []map[string]any{}
	sc := bufio.NewScanner(res.Body)
	sc.Buffer(make([]byte, 1<<20), 1<<24)
	for sc.Scan() {
		var ev map[string]any
		json.Unmarshal(sc.Bytes(), &ev)
		if e, ok := ev["error"].(map[string]any); ok {
			return nil, &Error{Code: fmt.Sprint(e["code"]), Message: fmt.Sprint(e["message"])}
		}
		out = append(out, ev)
	}
	return out, sc.Err()
}
