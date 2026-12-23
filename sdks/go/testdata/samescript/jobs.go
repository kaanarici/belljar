// SPDX-License-Identifier: Apache-2.0

// Signing in, staying signed in, and files. tests/integration/same-script.test.ts runs this on this machine and against
// a server.
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"

	belljar "github.com/kaanarici/belljar/sdks/go"
)

var (
	ctx  = context.Background()
	site = os.Getenv("SITE")
)

func must[T any](value T, err error) T {
	if err != nil {
		log.Fatal(err)
	}
	return value
}

func open(browser *belljar.Belljar, profile string) *belljar.BrowserSession {
	return must(browser.Open(ctx, belljar.OpenOptions{Allow: []string{site}, Profile: profile}))
}

func title(session *belljar.BrowserSession) any {
	return must(session.Snapshot(ctx, belljar.SnapshotCatalogInput{}))["title"]
}

func signIn(session *belljar.BrowserSession) {
	must(session.RegisterSecret(ctx, "pw", os.Getenv("PW"), belljar.SecretOptions{AllowedOrigins: []string{site}}))
	must(session.Goto(ctx, site+"/login", nil))
	must(session.Act(ctx, map[string]any{"op": "fill", "target": map[string]any{"name": "User"}, "value": "ada"}, nil))
	must(session.Act(ctx, map[string]any{"op": "fill", "target": map[string]any{"name": "Password"}, "secret": "pw"}, nil))
	button := map[string]any{"role": "button", "name": "Sign in"}
	must(session.Act(ctx, map[string]any{"op": "click", "target": button}, nil))
}

func main() {
	browser := belljar.CreateBrowser(belljar.Options{})
	defer browser.Close()

	session := open(browser, "")
	signIn(session)
	fmt.Println("signed in:", title(session))
	_, err := session.RegisterSecret(ctx, "other", os.Getenv("NOT_SET"), belljar.SecretOptions{AllowedOrigins: []string{site}})
	fmt.Println("not set:", err != nil && strings.Contains(err.Error(), "other is empty"))
	session.Close(ctx, "")

	session = open(browser, os.Getenv("ACCOUNT"))
	fmt.Println("first time:", session.Profile.IsNew())
	_, err = session.SaveProfile(ctx, belljar.SaveProfileOptions{})
	fmt.Println("too early:", strings.TrimSuffix(err.Error(), " (HTTP 409)"))
	signIn(session)
	must(session.SaveProfile(ctx, belljar.SaveProfileOptions{}))
	session.Close(ctx, "")
	session = open(browser, os.Getenv("ACCOUNT"))
	must(session.Goto(ctx, site+"/account", nil))
	fmt.Println("next time:", session.Profile.IsNew(), title(session))
	session.Close(ctx, "")

	session = open(browser, "")
	defer session.Close(ctx, "")
	must(session.Goto(ctx, site+"/files", nil))
	upload := func(path string) error {
		_, err := session.Act(ctx, map[string]any{"op": "upload", "target": "input[type=file]", "files": []string{path}}, nil)
		return err
	}
	var refused *belljar.ActionRefusalError
	if errors.As(upload(os.Getenv("RESUME")), &refused) {
		fmt.Println("not given:", refused.Reason)
	}
	resume := must(session.UploadFile(ctx, os.Getenv("RESUME")))
	if err := upload(resume.Path); err != nil {
		log.Fatal(err)
	}
	fmt.Println("uploaded:", title(session))
	for _, name := range []string{"Get CSV", "Get totals"} {
		must(session.Act(ctx, map[string]any{"op": "click", "target": map[string]any{"name": name}}, nil))
		file := must(session.WaitForDownload(ctx, 0))
		saved := must(session.DownloadFile(ctx, file.SuggestedFilename, filepath.Join(os.Getenv("OUT"), file.SuggestedFilename)))
		fmt.Println("downloaded:", file.SuggestedFilename, saved.Bytes)
	}
}
