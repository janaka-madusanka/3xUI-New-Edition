// Package packagerouting invokes a fixed, root-installed routing helper.
package packagerouting

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"time"
)

const Helper = "/usr/local/libexec/3x-ui-package-routing"

type Route struct {
	InboundID    int      `json:"inboundId"`
	PublicPort   int      `json:"publicPort"`
	InternalPort int      `json:"internalPort"`
	Transport    string   `json:"transport"`
	Names        []string `json:"names"`
}
type Request struct {
	Owner  int     `json:"owner"`
	Routes []Route `json:"routes"`
}

var label = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)

func Validate(req Request) error {
	if req.Owner < 1 || len(req.Routes) < 1 || len(req.Routes) > 500 {
		return errors.New("invalid routing request")
	}
	ids := map[int]bool{}
	for _, r := range req.Routes {
		if r.InboundID < 1 || ids[r.InboundID] || r.PublicPort < 1 || r.PublicPort > 65535 || r.InternalPort < 1024 || r.InternalPort > 65535 || r.PublicPort == r.InternalPort || r.PublicPort == 22 || r.PublicPort == 53 || r.PublicPort == 111 {
			return errors.New("invalid or duplicate routing ports/IDs")
		}
		ids[r.InboundID] = true
		if (r.Transport != "tcp" && r.Transport != "xhttp") || len(r.Names) < 1 || len(r.Names) > 20 {
			return errors.New("invalid route transport or names")
		}
		for _, name := range r.Names {
			if len(name) > 253 || !validName(name) {
				return errors.New("invalid routing hostname")
			}
		}
	}
	return nil
}
func validName(s string) bool {
	start := 0
	for i := 0; i <= len(s); i++ {
		if i == len(s) || s[i] == '.' {
			if !label.MatchString(s[start:i]) {
				return false
			}
			start = i + 1
		}
	}
	return true
}
func Apply(ctx context.Context, req Request) (json.RawMessage, error) {
	if err := Validate(req); err != nil {
		return nil, err
	}
	return invoke(ctx, "", req)
}

// CheckPort reports local listener and AWS security-group permission separately.
func CheckPort(ctx context.Context, port int) (json.RawMessage, error) {
	if port < 1 || port > 65535 {
		return nil, errors.New("invalid public port")
	}
	return invoke(ctx, "--check-port", map[string]int{"port": port})
}
func invoke(ctx context.Context, argument string, req any) (json.RawMessage, error) {
	if runtime.GOOS != "linux" || os.Getenv("XUI_PACKAGE_ROUTING") != "1" {
		return nil, errors.New("automatic routing needs one-time Linux helper setup and XUI_PACKAGE_ROUTING=1; use manual export until configured")
	}
	info, err := os.Lstat(Helper)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0022 != 0 || !rootOwned(info) {
		return nil, errors.New("install the root-owned package routing helper first")
	}
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 150*time.Second)
	defer cancel()
	args := []string{}
	if argument != "" {
		args = append(args, argument)
	}
	cmd := exec.CommandContext(ctx, Helper, args...)
	cmd.Stdin = bytes.NewReader(body)
	output, runErr := cmd.Output()
	if len(output) > 65536 {
		return nil, errors.New("routing helper returned an oversized response")
	}
	var result struct {
		Success bool            `json:"success"`
		Msg     string          `json:"msg"`
		Obj     json.RawMessage `json:"obj"`
	}
	if json.Unmarshal(output, &result) != nil {
		return nil, errors.New("routing helper unavailable or timed out; inspect server configuration before enabling inbounds")
	}
	if !result.Success || runErr != nil {
		return nil, fmt.Errorf("routing was not applied: %s", result.Msg)
	}
	return result.Obj, nil
}
