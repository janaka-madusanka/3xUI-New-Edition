package controller

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/mhsanaei/3x-ui/v3/internal/database"
	"github.com/mhsanaei/3x-ui/v3/internal/database/model"
	"github.com/mhsanaei/3x-ui/v3/internal/packagerouting"
	"github.com/mhsanaei/3x-ui/v3/internal/web/service"
	"gorm.io/gorm"
)

var applyPackageTransferRoutes = packagerouting.Apply

// Portable manifests intentionally omit clients, usage, secrets and file paths.
type portablePackage struct {
	Key             string `json:"key"`
	SourceInboundID int    `json:"sourceInboundId"`
	SourceProfileID int    `json:"sourceProfileId"`
	Name            string `json:"name"`
	PublicPort      int    `json:"publicPort"`
	SNI             string `json:"sni"`
	Transport       string `json:"transport"`
}
type packageManifest struct {
	Version  int               `json:"version"`
	Packages []portablePackage `json:"packages"`
}
type packageImportInput struct {
	Manifest        packageManifest `json:"manifest"`
	Address         string          `json:"address"`
	VerifyName      string          `json:"verifyName"`
	TemplateID      int             `json:"templateId"`
	XHTTPTemplateID int             `json:"xhttpTemplateId"`
	StartPort       int             `json:"startPort"`
	PlanToken       string          `json:"planToken"`
}
type transferRoute struct {
	Tag          string `json:"tag"`
	PublicPort   int    `json:"publicPort"`
	InternalPort int    `json:"internalPort"`
	SNI          string `json:"sni"`
	Transport    string `json:"transport"`
	ExistingID   int    `json:"existingId,omitempty"`
	Stream       string `json:"-"`
	Settings     string `json:"-"`
}
type transferMapping struct {
	Key              string `json:"key"`
	SourceInboundID  int    `json:"sourceInboundId"`
	SourceProfileID  int    `json:"sourceProfileId"`
	InboundID        int    `json:"inboundId"`
	PackageProfileID int    `json:"packageProfileId"`
}
type transferPlan struct {
	Routes    []transferRoute   `json:"routes"`
	Packages  []portablePackage `json:"packages"`
	PlanToken string            `json:"planToken"`
}

func (a *InboundController) exportPackageSetup(c *gin.Context) {
	owner := packageUser(c)
	if owner == 0 {
		return
	}
	db := database.GetDB()
	var profiles []model.PackageProfile
	var inbounds []model.Inbound
	var ports []model.PackagePort
	for _, query := range []struct {
		dest  any
		order string
	}{{&profiles, "id"}, {&inbounds, "id"}, {&ports, "id"}} {
		if err := db.Where("user_id = ?", owner).Order(query.order).Find(query.dest).Error; err != nil {
			jsonMsg(c, "Export failed", err)
			return
		}
	}
	manifest := packageManifest{Version: 1, Packages: []portablePackage{}}
	warnings := []string{}
	represented := map[int]bool{}
	for _, profile := range profiles {
		var ib *model.Inbound
		for i := range inbounds {
			if inbounds[i].Id == profile.InboundID {
				ib = &inbounds[i]
			}
		}
		public := 0
		for _, port := range ports {
			if port.Id == profile.PortID {
				public = port.Port
			}
		}
		if ib == nil || ib.NodeID != nil || public == 0 {
			jsonMsg(c, "Export failed", errors.New("a named package has a missing local inbound or main port"))
			return
		}
		transport, _, _, err := portableInbound(ib)
		if err != nil {
			jsonMsg(c, "Export failed", fmt.Errorf("package %s: %w", profile.Name, err))
			return
		}
		manifest.Packages = append(manifest.Packages, portablePackage{Key: fmt.Sprintf("profile-%d", profile.Id), SourceInboundID: ib.Id, SourceProfileID: profile.Id, Name: profile.Name, PublicPort: public, SNI: profile.SNI, Transport: transport})
		represented[ib.Id] = true
	}
	for i := range inbounds {
		ib := &inbounds[i]
		if represented[ib.Id] || ib.NodeID != nil {
			continue
		}
		transport, sni, public, err := portableInbound(ib)
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("Inbound %d skipped: %s", ib.Id, err))
			continue
		}
		manifest.Packages = append(manifest.Packages, portablePackage{Key: fmt.Sprintf("inbound-%d", ib.Id), SourceInboundID: ib.Id, Name: ib.Remark, PublicPort: public, SNI: sni, Transport: transport})
	}
	c.Header("Cache-Control", "no-store")
	jsonObj(c, map[string]any{"manifest": manifest, "warnings": warnings}, nil)
}
func portableInbound(ib *model.Inbound) (string, string, int, error) {
	var s struct {
		Network  string `json:"network"`
		Security string `json:"security"`
		TLS      struct {
			SNI string `json:"serverName"`
		} `json:"tlsSettings"`
		HTTP struct {
			Host string `json:"host"`
		} `json:"xhttpSettings"`
		External []struct {
			Port int `json:"port"`
		} `json:"externalProxy"`
	}
	if ib.Protocol != "vless" || json.Unmarshal([]byte(ib.StreamSettings), &s) != nil {
		return "", "", 0, errors.New("only VLESS TCP/TLS and encrypted XHTTP are portable")
	}
	transport, sni := "tcp", s.TLS.SNI
	if s.Network == "xhttp" && s.Security == "none" {
		transport = "xhttp"
		sni = s.HTTP.Host
	} else if (s.Network != "tcp" && s.Network != "raw") || s.Security != "tls" {
		return "", "", 0, errors.New("unsupported transport")
	}
	public := ib.Port
	if len(s.External) == 1 {
		public = s.External[0].Port
	} else if len(s.External) > 1 || ib.Listen == "127.0.0.1" || ib.Listen == "::1" {
		return "", "", 0, errors.New("public port is unknown; configure one public external endpoint first")
	}
	probe := packagerouting.Request{Owner: 1, Routes: []packagerouting.Route{{InboundID: 1, PublicPort: public, InternalPort: 65534, Transport: transport, Names: []string{sni}}}}
	if public == 65534 {
		probe.Routes[0].InternalPort = 65533
	}
	if err := packagerouting.Validate(probe); err != nil {
		return "", "", 0, err
	}
	return transport, sni, public, nil
}
func validTransferName(name string) bool {
	probe := packagerouting.Request{Owner: 1, Routes: []packagerouting.Route{{InboundID: 1, PublicPort: 443, InternalPort: 10443, Transport: "tcp", Names: []string{name}}}}
	return packagerouting.Validate(probe) == nil
}
func (a *InboundController) planPackageImport(owner int, input packageImportInput) (*transferPlan, error) {
	if input.Manifest.Version != 1 || len(input.Manifest.Packages) < 1 || len(input.Manifest.Packages) > 200 {
		return nil, errors.New("manifest must contain 1 to 200 packages with version 1")
	}
	if !validTransferName(input.Address) || !validTransferName(input.VerifyName) || input.Address == "localhost" || strings.HasPrefix(input.Address, "127.") || input.StartPort < 1024 || input.StartPort > 65535 {
		return nil, errors.New("enter target public hostname, certificate verification hostname and internal port start")
	}
	db := database.GetDB()
	var all []model.Inbound
	if err := db.Where("node_id IS NULL").Find(&all).Error; err != nil {
		return nil, err
	}
	settings := service.SettingService{}
	panel, err := settings.GetListenPort()
	if err != nil {
		return nil, err
	}
	sub, err := settings.GetSubPort()
	if err != nil {
		return nil, err
	}
	used := map[int]bool{panel: true, sub: true}
	for _, ib := range all {
		used[ib.Port] = true
	}
	keys, names := map[string]bool{}, map[string]bool{}
	publicPorts := map[int]bool{}
	tags := map[string]bool{}
	entries := append([]portablePackage(nil), input.Manifest.Packages...)
	sort.Slice(entries, func(i, j int) bool { return entries[i].Key < entries[j].Key })
	for _, p := range entries {
		nameKey := fmt.Sprintf("%d:%s", p.PublicPort, p.Name)
		if p.Key == "" || len(p.Key) > 80 || keys[p.Key] || p.Name == "" || p.Name != strings.TrimSpace(p.Name) || len(p.Name) > 256 || names[nameKey] || p.SourceInboundID < 1 || p.SourceProfileID < 0 || p.PublicPort == panel || p.PublicPort == sub {
			return nil, errors.New("duplicate or invalid package identity/name, or reserved main port")
		}
		keys[p.Key] = true
		names[nameKey] = true
		used[p.PublicPort] = true
		publicPorts[p.PublicPort] = true
	}
	plan := &transferPlan{Packages: entries, Routes: []transferRoute{}}
	grouped := map[string]int{}
	next := input.StartPort
	for _, p := range entries {
		routeKey := fmt.Sprintf("%d:%s:%s", p.PublicPort, p.Transport, p.SNI)
		if _, ok := grouped[routeKey]; ok {
			continue
		}
		for _, r := range plan.Routes {
			if r.PublicPort == p.PublicPort && r.Transport != p.Transport {
				return nil, errors.New("TLS and plain HTTP cannot share a main port")
			}
		}
		r := transferRoute{Tag: fmt.Sprintf("nexa-pkg-%d-%s-%s", p.PublicPort, p.Transport, strings.ReplaceAll(p.SNI, ".", "-")), PublicPort: p.PublicPort, SNI: p.SNI, Transport: p.Transport}
		for _, ib := range all {
			if ib.Tag == r.Tag {
				if ib.UserId != owner || ib.Listen != "127.0.0.1" || ib.Protocol != "vless" {
					return nil, errors.New("managed route tag belongs to another user or listener")
				}
				r.ExistingID = ib.Id
				r.InternalPort = ib.Port
			}
		}
		if r.InternalPort == 0 {
			for used[next] && next <= 65535 {
				next++
			}
			if next > 65535 {
				return nil, errors.New("internal port range exhausted")
			}
			r.InternalPort = next
			used[next] = true
			next++
		}
		if publicPorts[r.InternalPort] || tags[r.Tag] {
			return nil, errors.New("internal/public port collision")
		}
		probe := packagerouting.Request{Owner: owner, Routes: []packagerouting.Route{{InboundID: len(plan.Routes) + 1, PublicPort: p.PublicPort, InternalPort: r.InternalPort, Transport: p.Transport, Names: []string{p.SNI}}}}
		if err := packagerouting.Validate(probe); err != nil {
			return nil, err
		}
		r.Stream, r.Settings, err = buildTransferStream(owner, input, r)
		if err != nil {
			return nil, err
		}
		if r.ExistingID != 0 {
			var ib model.Inbound
			db.First(&ib, r.ExistingID)
			var actual, want map[string]any
			if json.Unmarshal([]byte(ib.StreamSettings), &actual) != nil || json.Unmarshal([]byte(r.Stream), &want) != nil {
				return nil, errors.New("invalid existing route")
			}
			for _, key := range []string{"network", "security", "externalProxy", "tlsSettings", "tcpSettings", "xhttpSettings"} {
				a, _ := json.Marshal(actual[key])
				b, _ := json.Marshal(want[key])
				if string(a) != string(b) {
					return nil, errors.New("existing route differs; no existing client settings were changed")
				}
			}
			var actualProtocol, wantedProtocol map[string]any
			if json.Unmarshal([]byte(ib.Settings), &actualProtocol) != nil || json.Unmarshal([]byte(r.Settings), &wantedProtocol) != nil {
				return nil, errors.New("invalid existing protocol")
			}
			for _, key := range []string{"encryption", "decryption"} {
				actualValue, _ := actualProtocol[key].(string)
				wantedValue, _ := wantedProtocol[key].(string)
				if actualValue == "" && r.Transport == "tcp" {
					actualValue = "none"
				}
				if actualValue != wantedValue {
					return nil, errors.New("existing route encryption differs; use its original target template")
				}
			}

		}
		for _, profile := range entries {
			if profile.PublicPort == p.PublicPort && profile.SNI == p.SNI && profile.Transport == p.Transport {
				var saved model.PackageProfile
				err := db.Where("user_id = ? AND port_id IN (SELECT id FROM package_ports WHERE user_id = ? AND port = ?) AND name = ?", owner, owner, p.PublicPort, profile.Name).First(&saved).Error
				if err == nil && (saved.InboundID != r.ExistingID || saved.SNI != p.SNI) {
					return nil, errors.New("target package name already belongs to another route")
				}
				if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
					return nil, err
				}
			}
		}
		tags[r.Tag] = true
		grouped[routeKey] = len(plan.Routes)
		plan.Routes = append(plan.Routes, r)
	}
	// Include the full planned configuration in the digest, including target-only certificates/keys.
	raw, _ := json.Marshal(struct {
		Owner   int
		Input   packageImportInput
		Routes  []transferRoute
		Secrets []string
	}{owner, func() packageImportInput { input.PlanToken = ""; return input }(), plan.Routes, func() []string {
		out := []string{}
		for _, r := range plan.Routes {
			out = append(out, r.Stream, r.Settings)
		}
		return out
	}()})
	hash := sha256.Sum256(raw)
	plan.PlanToken = hex.EncodeToString(hash[:])
	return plan, nil
}
func buildTransferStream(owner int, input packageImportInput, r transferRoute) (string, string, error) {
	id := input.TemplateID
	if r.Transport == "xhttp" {
		id = input.XHTTPTemplateID
	}
	var template model.Inbound
	if err := database.GetDB().Where("id = ? AND user_id = ? AND node_id IS NULL", id, owner).First(&template).Error; err != nil {
		return "", "", errors.New("select a target-server certificate/transport template")
	}
	var stream map[string]any
	var protocol map[string]any
	if template.Protocol != "vless" || json.Unmarshal([]byte(template.StreamSettings), &stream) != nil || json.Unmarshal([]byte(template.Settings), &protocol) != nil {
		return "", "", errors.New("invalid target template")
	}
	ext := map[string]any{"forceTls": "same", "dest": input.Address, "port": r.PublicPort, "remark": ""}
	settings := map[string]any{"clients": []any{}, "encryption": "none", "decryption": "none"}
	out := map[string]any{"network": "tcp", "security": "tls", "tcpSettings": map[string]any{"header": map[string]any{"type": "none"}}}
	if r.Transport == "tcp" {
		tls, _ := stream["tlsSettings"].(map[string]any)
		certs, _ := tls["certificates"].([]any)
		clean := []any{}
		for _, entry := range certs {
			cert, _ := entry.(map[string]any)
			file, _ := cert["certificateFile"].(string)
			key, _ := cert["keyFile"].(string)
			usage, _ := cert["usage"].(string)
			if file != "" && key != "" && (usage == "" || usage == "encipherment") {
				clean = append(clean, map[string]any{"certificateFile": file, "keyFile": key, "usage": "encipherment"})
			}
		}
		if stream["security"] != "tls" || len(clean) == 0 {
			return "", "", errors.New("target TLS template requires local certificate and key files")
		}
		out["tlsSettings"] = map[string]any{"certificates": clean, "serverName": r.SNI, "rejectUnknownSni": false, "minVersion": "1.2", "maxVersion": "1.3", "alpn": []string{"h2", "http/1.1"}, "fingerprint": "chrome", "allowInsecure": false, "verifyPeerCertByName": input.VerifyName}
		ext["sni"] = r.SNI
		ext["fingerprint"] = "chrome"
		ext["alpn"] = []string{"h2", "http/1.1"}
		ext["verifyPeerCertByName"] = input.VerifyName
		ext["allowInsecure"] = false
	} else {
		enc, _ := protocol["encryption"].(string)
		dec, _ := protocol["decryption"].(string)
		if stream["network"] != "xhttp" || stream["security"] != "none" || enc == "" || dec == "" || enc == "none" || dec == "none" {
			return "", "", errors.New("target XHTTP template must have native VLESS encryption")
		}
		settings["encryption"] = enc
		settings["decryption"] = dec
		out = map[string]any{"network": "xhttp", "security": "none", "xhttpSettings": map[string]any{"host": r.SNI, "path": "/nexa-packages", "mode": "packet-up"}}
	}
	out["externalProxy"] = []any{ext}
	s, _ := json.Marshal(out)
	p, _ := json.Marshal(settings)
	return string(s), string(p), nil
}
func bindTransferInput(c *gin.Context) (packageImportInput, error) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 256*1024)
	var input packageImportInput
	decoder := json.NewDecoder(c.Request.Body)
	decoder.DisallowUnknownFields()
	err := decoder.Decode(&input)
	if err == nil {
		var extra any
		if decoder.Decode(&extra) != io.EOF {
			err = errors.New("only one JSON document is permitted")
		}
	}
	return input, err
}
func (a *InboundController) previewPackageImport(c *gin.Context) {
	owner := packageUser(c)
	if owner == 0 {
		return
	}
	input, err := bindTransferInput(c)
	if err != nil {
		jsonMsg(c, "Invalid manifest", err)
		return
	}
	packageProfileMu.Lock()
	defer packageProfileMu.Unlock()
	plan, err := a.planPackageImport(owner, input)
	c.Header("Cache-Control", "no-store")
	jsonObj(c, plan, err)
}
func (a *InboundController) importPackageSetup(c *gin.Context) {
	owner := packageUser(c)
	if owner == 0 {
		return
	}
	input, err := bindTransferInput(c)
	if err != nil {
		jsonMsg(c, "Invalid manifest", err)
		return
	}
	packageProfileMu.Lock()
	defer packageProfileMu.Unlock()
	plan, err := a.planPackageImport(owner, input)
	if err != nil {
		jsonMsg(c, "Import preflight failed", err)
		return
	}
	if input.PlanToken == "" || plan.PlanToken != input.PlanToken {
		jsonMsg(c, "Preview changed", errors.New("target setup changed; request a fresh preview before importing"))
		return
	}
	mappings := []transferMapping{}
	request := packagerouting.Request{Owner: owner}
	fail := func(err error) {
		jsonObj(c, map[string]any{"complete": false, "mappings": mappings, "retryable": true}, err)
	}
	for _, r := range plan.Routes {
		id := r.ExistingID
		if id == 0 {
			ib := &model.Inbound{UserId: owner, Protocol: "vless", Listen: "127.0.0.1", Port: r.InternalPort, Tag: r.Tag, Remark: r.SNI, Enable: false, Settings: r.Settings, StreamSettings: r.Stream, Sniffing: `{"enabled":false}`, ShareAddrStrategy: "custom", ShareAddr: input.Address, TrafficReset: "never", DisableFlow: true}
			saved, restart, err := a.inboundService.AddInbound(ib)
			if restart {
				a.xrayService.SetToNeedRestart()
			}
			if err != nil {
				fail(err)
				return
			}
			id = saved.Id
		}
		port := model.PackagePort{UserID: owner, Port: r.PublicPort}
		if err := database.GetDB().Where("user_id = ? AND port = ?", owner, r.PublicPort).FirstOrCreate(&port).Error; err != nil {
			fail(err)
			return
		}
		for _, p := range plan.Packages {
			if p.PublicPort == r.PublicPort && p.SNI == r.SNI && p.Transport == r.Transport {
				profile, err := a.registerPackageProfile(owner, packageProfileInput{PortID: port.Id, InboundID: id, Name: p.Name, SNI: p.SNI})
				if err != nil {
					fail(err)
					return
				}
				mappings = append(mappings, transferMapping{Key: p.Key, SourceInboundID: p.SourceInboundID, SourceProfileID: p.SourceProfileID, InboundID: id, PackageProfileID: profile.Id})
			}
		}
		request.Routes = append(request.Routes, packagerouting.Route{InboundID: id, PublicPort: r.PublicPort, InternalPort: r.InternalPort, Transport: r.Transport, Names: []string{r.SNI}})
	}
	// Idempotent drafts are retained on failures; no existing inbound/client is deleted or overwritten.
	if _, err := applyPackageTransferRoutes(c.Request.Context(), request); err != nil {
		fail(err)
		return
	}
	for _, route := range request.Routes {
		restart, err := a.inboundService.SetInboundEnable(route.InboundID, true)
		if restart {
			a.xrayService.SetToNeedRestart()
		}
		if err != nil {
			fail(err)
			return
		}
	}
	service.InvalidateSubData()
	a.broadcastInboundsUpdate(owner)
	jsonObj(c, map[string]any{"complete": true, "mappings": mappings, "routesApplied": true}, nil)
}
