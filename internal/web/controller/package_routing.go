package controller

import (
	"encoding/json"
	"errors"
	"github.com/gin-gonic/gin"
	"github.com/mhsanaei/3x-ui/v3/internal/database"
	"github.com/mhsanaei/3x-ui/v3/internal/database/model"
	"github.com/mhsanaei/3x-ui/v3/internal/packagerouting"
	"github.com/mhsanaei/3x-ui/v3/internal/web/service"
	"github.com/mhsanaei/3x-ui/v3/internal/web/session"
	"net/http"
	"strings"
)

func (a *InboundController) applyPackageRouting(c *gin.Context) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1024*1024)
	var body struct {
		Routes []struct {
			InboundID  int      `json:"inboundId"`
			PublicPort int      `json:"publicPort"`
			Transport  string   `json:"transport"`
			Names      []string `json:"names"`
		} `json:"routes"`
	}
	fail := func(err error) { jsonMsg(c, "Package routing", err) }
	if err := c.ShouldBindJSON(&body); err != nil {
		fail(errors.New("invalid routing request"))
		return
	}
	user := session.GetLoginUser(c)
	if user == nil {
		c.AbortWithStatus(http.StatusUnauthorized)
		return
	}
	if len(body.Routes) < 1 || len(body.Routes) > 500 {
		fail(errors.New("select 1 to 500 saved package inbounds"))
		return
	}
	settings := &service.SettingService{}
	webPort, err := settings.GetListenPort()
	if err != nil {
		fail(err)
		return
	}
	subPort, err := settings.GetSubPort()
	if err != nil {
		fail(err)
		return
	}
	request := packagerouting.Request{Owner: user.Id}
	for _, route := range body.Routes {
		if route.PublicPort == webPort || route.PublicPort == subPort {
			fail(errors.New("public port is reserved for the panel/subscription service; move that service or use a test port first"))
			return
		}
		var ib model.Inbound
		if err := database.GetDB().Where("id = ? AND user_id = ? AND node_id IS NULL", route.InboundID, user.Id).First(&ib).Error; err != nil {
			fail(errors.New("package inbound is unavailable or belongs to another user/node"))
			return
		}
		if ib.Protocol != "vless" || ib.Listen != "127.0.0.1" || !strings.HasPrefix(ib.Tag, "nexa-pkg-") {
			fail(errors.New("only local wizard-managed VLESS inbounds can configure automatic routing"))
			return
		}
		var stream struct {
			Network  string `json:"network"`
			Security string `json:"security"`
			TLS      struct {
				ServerName string `json:"serverName"`
			} `json:"tlsSettings"`
			HTTP struct {
				Host string `json:"host"`
				Path string `json:"path"`
			} `json:"xhttpSettings"`
			External []struct {
				Port int `json:"port"`
			} `json:"externalProxy"`
		}
		if json.Unmarshal([]byte(ib.StreamSettings), &stream) != nil || len(stream.External) != 1 || stream.External[0].Port != route.PublicPort || len(route.Names) == 0 {
			fail(errors.New("routing does not match the saved public endpoint"))
			return
		}
		if route.Transport == "tcp" {
			if stream.Security != "tls" || (stream.Network != "tcp" && stream.Network != "raw") || stream.TLS.ServerName != route.Names[0] {
				fail(errors.New("TLS routing does not match the inbound"))
				return
			}
		} else if route.Transport != "xhttp" || stream.Network != "xhttp" || stream.Security != "none" || stream.HTTP.Host != route.Names[0] || stream.HTTP.Path != "/nexa-packages" {
			fail(errors.New("XHTTP routing does not match the inbound"))
			return
		}
		request.Routes = append(request.Routes, packagerouting.Route{InboundID: ib.Id, InternalPort: ib.Port, PublicPort: route.PublicPort, Transport: route.Transport, Names: route.Names})
	}
	obj, err := packagerouting.Apply(c.Request.Context(), request)
	if err != nil {
		fail(err)
		return
	}
	jsonObj(c, obj, nil)
}
