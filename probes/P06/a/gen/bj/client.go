// GENERATED from catalog.ts (v1.1). Do not edit.
package bj

const Version = "1.1"

type Client struct{ Rt *Rt }

type CreateInput struct {
	Url string `json:"url"`
}

func (c *Client) Create(in CreateInput) (map[string]any, error) {
	out, err := c.Rt.Call("create", in, false)
	if err != nil {
		return nil, err
	}
	return out.(map[string]any), nil
}

type SnapshotInput struct {
	Session string `json:"session"`
}

func (c *Client) Snapshot(in SnapshotInput) (map[string]any, error) {
	out, err := c.Rt.Call("snapshot", in, false)
	if err != nil {
		return nil, err
	}
	return out.(map[string]any), nil
}

type ActInput struct {
	Session string `json:"session"`
	Ref string `json:"ref"`
	Action string `json:"action"`
}

func (c *Client) Act(in ActInput) (map[string]any, error) {
	out, err := c.Rt.Call("act", in, false)
	if err != nil {
		return nil, err
	}
	return out.(map[string]any), nil
}

type UploadInput struct {
	Session string `json:"session"`
	Ref string `json:"ref"`
	Name string `json:"name"`
	DataB64 string `json:"data_b64"`
}

func (c *Client) Upload(in UploadInput) (map[string]any, error) {
	out, err := c.Rt.Call("upload", in, false)
	if err != nil {
		return nil, err
	}
	return out.(map[string]any), nil
}

type HandoffInput struct {
	Session string `json:"session"`
	To string `json:"to"`
	Reason *string `json:"reason,omitempty"`
}

func (c *Client) Handoff(in HandoffInput) (map[string]any, error) {
	out, err := c.Rt.Call("handoff", in, false)
	if err != nil {
		return nil, err
	}
	return out.(map[string]any), nil
}

type WatchInput struct {
	Session string `json:"session"`
	After int `json:"after"`
	Limit int `json:"limit"`
	WaitMs int `json:"wait_ms"`
}

func (c *Client) Watch(in WatchInput) ([]map[string]any, error) {
	out, err := c.Rt.Call("watch", in, true)
	if err != nil {
		return nil, err
	}
	return out.([]map[string]any), nil
}

type CloseInput struct {
	Session string `json:"session"`
}

func (c *Client) Close(in CloseInput) (map[string]any, error) {
	out, err := c.Rt.Call("close", in, false)
	if err != nil {
		return nil, err
	}
	return out.(map[string]any), nil
}
