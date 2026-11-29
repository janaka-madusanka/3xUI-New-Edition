package controller

import (
	"encoding/json"
	"fmt"
	"github.com/gin-gonic/gin"
	"github.com/mhsanaei/3x-ui/v3/internal/database"
	"github.com/mhsanaei/3x-ui/v3/internal/database/dbtest"
	"github.com/mhsanaei/3x-ui/v3/internal/database/model"
	"github.com/mhsanaei/3x-ui/v3/internal/sub"
	"github.com/mhsanaei/3x-ui/v3/internal/web/runtime"
	"github.com/mhsanaei/3x-ui/v3/internal/web/session"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestPackageProfilesShareInboundAndIsolateClients(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	t.Setenv("XUI_DB_FOLDER", dir)
	dbtest.InitDB(t, filepath.Join(dir, "x-ui.db"))
	prev := runtime.GetManager()
	runtime.SetManager(runtime.NewManager(runtime.LocalDeps{APIPort: func() int { return 0 }, SetNeedRestart: func() {}}))
	t.Cleanup(func() { runtime.SetManager(prev) })
	db := database.GetDB()
	port := model.PackagePort{UserID: 1, Port: 443}
	if err := db.Create(&port).Error; err != nil {
		t.Fatal(err)
	}
	ib := model.Inbound{UserId: 1, Protocol: "vless", Listen: "127.0.0.1", Port: 10443, Tag: "nexa-pkg-443-tcp-zoom-us", Settings: `{"clients":[],"decryption":"none"}`, StreamSettings: `{"network":"tcp","security":"tls","tlsSettings":{"serverName":"zoom.us"},"externalProxy":[{"dest":"vpn.example.com","port":443,"verifyPeerCertByName":"vpn.example.com"}]}`}
	if err := db.Create(&ib).Error; err != nil {
		t.Fatal(err)
	}
	engine := gin.New()
	owner := 1
	engine.Use(func(c *gin.Context) { session.SetAPIAuthUser(c, &model.User{Id: owner}) })
	a := &InboundController{}
	engine.POST("/profiles", a.addPackageProfile)
	engine.POST("/profiles/:packageId/clients", a.addPackageClient)
	engine.GET("/profiles/:packageId/clients", a.packageClients)
	request := func(method, path, body string) []byte {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		engine.ServeHTTP(w, req)
		return w.Body.Bytes()
	}
	create := func(name, sni string) []byte {
		return request("POST", "/profiles", fmt.Sprintf(`{"portId":%d,"inboundId":%d,"name":%q,"sni":%q}`, port.Id, ib.Id, name, sni))
	}
	for _, name := range []string{"Plan A", "Plan B", "Plan A"} {
		if got := string(create(name, "zoom.us")); !strings.Contains(got, `"success":true`) {
			t.Fatal(got)
		}
	}
	var rows []model.PackageProfile
	if err := db.Order("id").Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 || rows[0].InboundID != rows[1].InboundID || rows[0].ClientGroup == rows[1].ClientGroup || rows[0].HostGroupID == rows[1].HostGroupID {
		t.Fatalf("bad sharing: %+v", rows)
	}
	var hosts []model.Host
	db.Where("group_id IN ?", []string{rows[0].HostGroupID, rows[1].HostGroupID}).Find(&hosts)
	if len(hosts) != 2 {
		t.Fatalf("hosts: %d", len(hosts))
	}
	for i, h := range hosts {
		if h.Port != 443 || h.Address != "vpn.example.com" || h.Sni != "zoom.us" || h.VerifyPeerCertByName != "vpn.example.com" || h.Remark != rows[i].Name {
			t.Fatalf("bad endpoint: %+v", h)
		}
	}
	if got := string(create("Wrong SNI", "netflix.com")); strings.Contains(got, `"success":true`) {
		t.Fatal(got)
	}
	for i, p := range rows {
		got := request("POST", fmt.Sprintf("/profiles/%d/clients", p.Id), fmt.Sprintf(`{"email":"client-%d","totalGB":1073741824,"expiryTime":0}`, i))
		if !strings.Contains(string(got), `"success":true`) {
			t.Fatal(string(got))
		}
		links := sub.NewLinkProvider().LinksForClient("panel.example.com", &ib, fmt.Sprintf("client-%d", i))
		if len(links) != 1 || !strings.Contains(links[0], "vpn.example.com:443") || strings.Contains(links[0], ":10443") || !strings.Contains(links[0], "sni=zoom.us") {
			t.Fatalf("bad public link: %v", links)
		}
		var record model.ClientRecord
		if err := db.Where("email = ?", fmt.Sprintf("client-%d", i)).First(&record).Error; err != nil {
			t.Fatal(err)
		}
		if record.Group != p.ClientGroup || len(record.ClientHostRuleIds) != 1 {
			t.Fatalf("incorrect package binding: %+v", record)
		}
		var host model.Host
		if err := db.First(&host, record.ClientHostRuleIds[0]).Error; err != nil {
			t.Fatal(err)
		}
		if host.GroupId != p.HostGroupID || host.Remark != p.Name {
			t.Fatalf("wrong package host: %+v", host)
		}

	}

	got := request("GET", fmt.Sprintf("/profiles/%d/clients", rows[0].Id), "")
	var response struct {
		Success bool                 `json:"success"`
		Obj     []model.ClientRecord `json:"obj"`
	}
	if err := json.Unmarshal(got, &response); err != nil {
		t.Fatal(err)
	}
	if !response.Success || len(response.Obj) != 1 || response.Obj[0].Email != "client-0" {
		t.Fatal(string(got))
	}
	owner = 2
	if got := string(create("Other owner", "zoom.us")); strings.Contains(got, `"success":true`) {
		t.Fatal(got)
	}
	if got := string(request("GET", fmt.Sprintf("/profiles/%d/clients", rows[0].Id), "")); strings.Contains(got, `"success":true`) {
		t.Fatal(got)
	}
}
