// SPDX-License-Identifier: Apache-2.0

package belljar

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
)

// MaxUploadBytes is the largest file one upload may send.
const MaxUploadBytes = 100 * 1024 * 1024

func detectImageFormat(data []byte) (string, string) {
	pngMagic := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
	if bytes.HasPrefix(data, pngMagic) {
		return "png", "image/png"
	}
	if len(data) >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff {
		return "jpeg", "image/jpeg"
	}
	if len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		return "webp", "image/webp"
	}
	return "unknown", "application/octet-stream"
}

func redactURLToken(rawURL string) string {
	if base, _, ok := strings.Cut(rawURL, "#token="); ok {
		return base + "#token=[REDACTED]"
	}
	if base, _, ok := strings.Cut(rawURL, "ticket="); ok {
		return base + "ticket=[REDACTED]"
	}
	return rawURL
}

func formatRedactedStruct(s fmt.State, verb rune, view any) {
	switch {
	case verb == 'v' && s.Flag('#'):
		fmt.Fprintf(s, "%#v", view)
	case verb == 'v' && s.Flag('+'):
		fmt.Fprintf(s, "%+v", view)
	default:
		fmt.Fprintf(s, "%v", view)
	}
}

type TabInfo struct {
	TargetID string `json:"targetId"`
	URL      string `json:"url"`
	Title    string `json:"title"`
	Active   bool   `json:"active"`
	OpenerID string `json:"openerId,omitempty"`
}

type ScreenshotResult struct {
	Data     []byte
	Format   string
	MimeType string
	Bytes    int
	SHA256   string
	Meta     map[string]any
}

func newScreenshotResult(data []byte, meta map[string]any) ScreenshotResult {
	format, mimeType := detectImageFormat(data)
	sum := sha256.Sum256(data)
	return ScreenshotResult{
		Data:     data,
		Format:   format,
		MimeType: mimeType,
		Bytes:    len(data),
		SHA256:   hex.EncodeToString(sum[:]),
		Meta:     meta,
	}
}

type HandoffDetection struct {
	Needed  bool   `json:"needed"`
	URL     string `json:"url"`
	Kind    string `json:"kind,omitempty"`
	Reason  string `json:"reason,omitempty"`
	Outcome string `json:"outcome,omitempty"`
	Signal  string `json:"signal,omitempty"`
}

type HandoffIntervalSummary struct {
	Writer  string `json:"writer"`
	Writes  int    `json:"writes"`
	Outcome string `json:"outcome"`
}

type HandoffPauseResult struct {
	State string `json:"state"`
}

type HandoffResumeOptions struct {
	Reviewed     bool
	UpdatedState map[string]any
}

type HandoffResumeResult struct {
	State    string                  `json:"state"`
	Turn     *int                    `json:"turn,omitempty"`
	Interval *HandoffIntervalSummary `json:"interval,omitempty"`
	Snapshot map[string]any          `json:"snapshot,omitempty"`
}

type HandoffCancelResult struct {
	State string `json:"state"`
}

// DownloadEntry is a finished download. Filename is unique; SuggestedFilename is what the site called it.
type DownloadEntry struct {
	Filename          string `json:"filename"`
	Bytes             int64  `json:"bytes"`
	SuggestedFilename string `json:"suggestedFilename"`
	SHA256            string `json:"sha256"`
	URL               string `json:"url"`
}

// DownloadedFile is a download that was fetched: its content in Data, or in the file at Path.
type DownloadedFile struct {
	Filename string
	Bytes    int64
	SHA256   string
	Data     []byte
	Path     string
}

// SecretOptions says where a secret may go. Type "totp" takes the seed of a one-time code and fills today's code.
type SecretOptions struct {
	AllowedOrigins []string `json:"allowedOrigins"`
	Type           string   `json:"type,omitempty"`
	MinLength      int      `json:"minLength,omitempty"`
}

// SecretHandle is a registered secret, without its value.
type SecretHandle struct {
	Name           string   `json:"name"`
	AllowedOrigins []string `json:"allowedOrigins"`
	Type           string   `json:"type,omitempty"`
}

type UploadReceipt struct {
	UploadID string `json:"uploadId"`
	Filename string `json:"filename"`
	Path     string `json:"path"`
	Bytes    int64  `json:"bytes"`
	SHA256   string `json:"sha256"`
}

// OpenedProfile is the saved login a session was opened with. Version 0 has never been saved.
type OpenedProfile struct {
	Name    string `json:"name"`
	Version int    `json:"version"`
}

// IsNew says that nothing was saved under this name yet, so the session began empty.
func (p *OpenedProfile) IsNew() bool { return p.Version == 0 }

type SaveProfileOptions struct {
	// AllowedOrigins are the sites whose cookies and storage to keep. Default: every site in Allow and, with "*", the
	// one the session is on.
	AllowedOrigins []string
	// ExpectedVersion refuses when somebody saved it since that version.
	ExpectedVersion *int
}

type ProfileMetadata struct {
	PrincipalID    string   `json:"principalId"`
	ProfileID      string   `json:"profileId"`
	Version        int      `json:"version"`
	KeyID          string   `json:"keyId"`
	Algorithm      string   `json:"algorithm"`
	AllowedOrigins []string `json:"allowedOrigins"`
	CreatedAtMs    int64    `json:"createdAtMs"`
	UpdatedAtMs    int64    `json:"updatedAtMs"`
	ExpiresAtMs    *int64   `json:"expiresAtMs,omitempty"`
	RevokedAtMs    *int64   `json:"revokedAtMs,omitempty"`
}

type LiveViewGrantOptions struct {
	Mode           string
	TTLMs          int
	FPS            int
	IdempotencyKey string
}

type LiveViewGrant struct {
	GrantID     string
	Scope       string
	Mode        string
	Capability  string
	Generation  int
	ExpiresAtMs int64
	PageURL     string
	URL         string
	StreamURL   string
	FrameURL    string
	InputURL    string
	LivePath    string
	StreamPath  string
	FramePath   string
	InputPath   string
	Token       string
	Headers     map[string]string
}

func (g LiveViewGrant) Format(s fmt.State, verb rune) {
	type redactedLiveViewGrant struct {
		GrantID     string
		Scope       string
		Mode        string
		Capability  string
		Generation  int
		ExpiresAtMs int64
		PageURL     string
		URL         string
		StreamURL   string
		FrameURL    string
		InputURL    string
		Token       string
	}
	masked := ""
	if g.Token != "" {
		masked = "[REDACTED]"
	}
	formatRedactedStruct(s, verb, redactedLiveViewGrant{
		GrantID:     g.GrantID,
		Scope:       g.Scope,
		Mode:        g.Mode,
		Capability:  g.Capability,
		Generation:  g.Generation,
		ExpiresAtMs: g.ExpiresAtMs,
		PageURL:     g.PageURL,
		URL:         redactURLToken(g.URL),
		StreamURL:   g.StreamURL,
		FrameURL:    g.FrameURL,
		InputURL:    g.InputURL,
		Token:       masked,
	})
}

type CdpGrantOptions struct {
	Scope          string
	TTLMs          int
	Compatibility  string
	TicketTTLMs    int
	Extensions     []string
	IdempotencyKey string
}

type LoopbackCdpTicket struct {
	Token        string `json:"token"`
	ExpiresAtMs  int64  `json:"expiresAtMs"`
	DiscoveryURL string `json:"discoveryUrl"`
	WSURL        string `json:"wsUrl"`
}

func (t LoopbackCdpTicket) Format(s fmt.State, verb rune) {
	type redactedTicket struct {
		Token        string
		ExpiresAtMs  int64
		DiscoveryURL string
		WSURL        string
	}
	masked := ""
	if t.Token != "" {
		masked = "[REDACTED]"
	}
	formatRedactedStruct(s, verb, redactedTicket{
		Token:        masked,
		ExpiresAtMs:  t.ExpiresAtMs,
		DiscoveryURL: redactURLToken(t.DiscoveryURL),
		WSURL:        redactURLToken(t.WSURL),
	})
}

type CdpGrant struct {
	GrantID       string
	Scope         string
	Capability    string
	Generation    int
	ExpiresAtMs   int64
	CdpBaseURL    string
	DiscoveryURL  string
	WSURL         string
	CdpBasePath   string
	DiscoveryPath string
	WSPath        string
	Token         string
	Headers       map[string]string
	Ticket        *LoopbackCdpTicket
}

func (g CdpGrant) Format(s fmt.State, verb rune) {
	type redactedCdpGrant struct {
		GrantID      string
		Scope        string
		Capability   string
		Generation   int
		ExpiresAtMs  int64
		CdpBaseURL   string
		DiscoveryURL string
		WSURL        string
		Token        string
		Ticket       *LoopbackCdpTicket
	}
	masked := ""
	if g.Token != "" {
		masked = "[REDACTED]"
	}
	formatRedactedStruct(s, verb, redactedCdpGrant{
		GrantID:      g.GrantID,
		Scope:        g.Scope,
		Capability:   g.Capability,
		Generation:   g.Generation,
		ExpiresAtMs:  g.ExpiresAtMs,
		CdpBaseURL:   g.CdpBaseURL,
		DiscoveryURL: g.DiscoveryURL,
		WSURL:        g.WSURL,
		Token:        masked,
		Ticket:       g.Ticket,
	})
}
