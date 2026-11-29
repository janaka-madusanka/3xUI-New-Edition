package controller

import (
	"github.com/gin-gonic/gin"
	"github.com/mhsanaei/3x-ui/v3/internal/database"
	"github.com/mhsanaei/3x-ui/v3/internal/database/dbtest"
	"github.com/mhsanaei/3x-ui/v3/internal/database/model"
	"github.com/mhsanaei/3x-ui/v3/internal/web/session"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestPackageRoutingTokenScopes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, scope := range []string{model.ApiScopeMonitor, model.ApiScopeNodeSync, model.ApiScopeNodeAdmin, model.ApiScopeAdmin} {
		t.Run(scope, func(t *testing.T) {
			engine := gin.New()
			engine.Use(func(c *gin.Context) { c.Set("api_token_scope", scope) })
			a := &APIController{}
			group := engine.Group("/panel/api/inbounds")
			group.Use(a.enforceTokenScope)
			group.POST("/packageRouting/apply", func(c *gin.Context) { c.Status(http.StatusNoContent) })
			response := httptest.NewRecorder()
			engine.ServeHTTP(response, httptest.NewRequest("POST", "/panel/api/inbounds/packageRouting/apply", nil))
			want := http.StatusForbidden
			if scope == model.ApiScopeAdmin {
				want = http.StatusNoContent
			}
			if response.Code != want {
				t.Fatalf("status %d, want %d", response.Code, want)
			}
		})
	}
}
func TestPackageRoutingChecksOwnershipAndSavedEndpoint(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	t.Setenv("XUI_DB_FOLDER", dir)
	t.Setenv("XUI_PACKAGE_ROUTING", "")
	dbtest.InitDB(t, filepath.Join(dir, "x-ui.db"))
	inbound := model.Inbound{UserId: 2, Protocol: "vless", Listen: "127.0.0.1", Port: 10443, Tag: "nexa-pkg-443-tcp-zoom-us", Settings: `{"clients":[],"decryption":"none"}`, StreamSettings: `{"network":"tcp","security":"tls","tlsSettings":{"serverName":"zoom.us"},"externalProxy":[{"port":443}]}`}
	if err := database.GetDB().Create(&inbound).Error; err != nil {
		t.Fatal(err)
	}
	engine := gin.New()
	engine.Use(func(c *gin.Context) { session.SetAPIAuthUser(c, &model.User{Id: 1}) })
	a := &InboundController{}
	engine.POST("/apply", a.applyPackageRouting)
	body := `{"routes":[{"inboundId":` + strconv.Itoa(inbound.Id) + `,"publicPort":443,"transport":"tcp","names":["zoom.us"]}]}`
	request := func(body string) string {
		response := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/apply", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		engine.ServeHTTP(response, req)
		return response.Body.String()
	}
	if got := request(body); !strings.Contains(got, "belongs to another") {
		t.Fatal(got)
	}
	if err := database.GetDB().Model(&inbound).Update("user_id", 1).Error; err != nil {
		t.Fatal(err)
	}
	if got := request(strings.Replace(body, "zoom.us", "netflix.com", 1)); !strings.Contains(got, "does not match") {
		t.Fatal(got)
	}
	if got := request(body); !strings.Contains(got, "one-time Linux helper") {
		t.Fatal(got)
	}
}
