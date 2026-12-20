// Alternative B: handwritten Go client. Descriptors is checked by check.ts.
package bj

const Version = "1.1"

var Descriptors = map[string][]string{
	"create":   {"url"},
	"snapshot": {"session"},
	"act":      {"session", "ref", "action"},
	"upload":   {"session", "ref", "name", "data_b64"},
	"handoff":  {"session", "to", "reason"},
	"watch":    {"session", "after", "limit", "wait_ms"},
	"close":    {"session"},
}

type Client struct{ Rt *Rt }

type CreateInput struct {
	Url string `json:"url"`
}
type SnapshotInput struct {
	Session string `json:"session"`
}
type ActInput struct {
	Session string `json:"session"`
	Ref     string `json:"ref"`
	Action  string `json:"action"`
}
type UploadInput struct {
	Session string `json:"session"`
	Ref     string `json:"ref"`
	Name    string `json:"name"`
	DataB64 string `json:"data_b64"`
}
type HandoffInput struct {
	Session string  `json:"session"`
	To      string  `json:"to"`
	Reason  *string `json:"reason,omitempty"`
}
type WatchInput struct {
	Session string `json:"session"`
	After   int    `json:"after"`
	Limit   int    `json:"limit"`
	WaitMs  int    `json:"wait_ms"`
}
type CloseInput struct {
	Session string `json:"session"`
}

func (c *Client) one(op string, in any) (map[string]any, error) {
	out, err := c.Rt.Call(op, in, false)
	if err != nil {
		return nil, err
	}
	return out.(map[string]any), nil
}

func (c *Client) Create(in CreateInput) (map[string]any, error)     { return c.one("create", in) }
func (c *Client) Snapshot(in SnapshotInput) (map[string]any, error) { return c.one("snapshot", in) }
func (c *Client) Act(in ActInput) (map[string]any, error)           { return c.one("act", in) }
func (c *Client) Upload(in UploadInput) (map[string]any, error)     { return c.one("upload", in) }
func (c *Client) Handoff(in HandoffInput) (map[string]any, error)   { return c.one("handoff", in) }
func (c *Client) Close(in CloseInput) (map[string]any, error)       { return c.one("close", in) }
func (c *Client) Watch(in WatchInput) ([]map[string]any, error) {
	out, err := c.Rt.Call("watch", in, true)
	if err != nil {
		return nil, err
	}
	return out.([]map[string]any), nil
}
