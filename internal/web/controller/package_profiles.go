package controller

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/mhsanaei/3x-ui/v3/internal/database"
	"github.com/mhsanaei/3x-ui/v3/internal/database/model"
	"github.com/mhsanaei/3x-ui/v3/internal/packagerouting"
	"github.com/mhsanaei/3x-ui/v3/internal/web/entity"
	"github.com/mhsanaei/3x-ui/v3/internal/web/service"
	"github.com/mhsanaei/3x-ui/v3/internal/web/session"
	"gorm.io/gorm"
)

var packageProfileMu sync.Mutex

func packageUser(c *gin.Context) int {
	u := session.GetLoginUser(c)
	if u == nil {
		c.AbortWithStatus(http.StatusUnauthorized)
		return 0
	}
	return u.Id
}
func (a *InboundController) packagePorts(c *gin.Context) {
	owner := packageUser(c)
	if owner == 0 {
		return
	}
	rows := []model.PackagePort{}
	err := database.GetDB().Where("user_id = ?", owner).Order("port").Find(&rows).Error
	jsonObj(c, rows, err)
}
func (a *InboundController) addPackagePort(c *gin.Context) {
	owner := packageUser(c)
	if owner == 0 {
		return
	}
	var body struct {
		Port int `json:"port"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		jsonMsg(c, "Invalid public port", err)
		return
	}
	probe := packagerouting.Request{Owner: owner, Routes: []packagerouting.Route{{InboundID: 1, PublicPort: body.Port, InternalPort: 10443, Transport: "tcp", Names: []string{"example.com"}}}}
	if body.Port == 10443 {
		probe.Routes[0].InternalPort = 10444
	}
	if err := packagerouting.Validate(probe); err != nil {
		jsonMsg(c, "Invalid public port", err)
		return
	}
	settings := service.SettingService{}
	panel, err := settings.GetListenPort()
	if err != nil {
		jsonMsg(c, "Settings unavailable", err)
		return
	}
	sub, err := settings.GetSubPort()
	if err != nil {
		jsonMsg(c, "Settings unavailable", err)
		return
	}
	if body.Port == panel || body.Port == sub {
		jsonMsg(c, "Port unavailable", errors.New("port is reserved for the panel or subscription service"))
		return
	}
	row := model.PackagePort{UserID: owner, Port: body.Port}
	err = database.GetDB().Where("user_id = ? AND port = ?", owner, body.Port).FirstOrCreate(&row).Error
	jsonObj(c, row, err)
}
func (a *InboundController) packageProfiles(c *gin.Context) {
	owner := packageUser(c)
	if owner == 0 {
		return
	}
	rows := []model.PackageProfile{}
	err := database.GetDB().Where("user_id = ?", owner).Order("id").Find(&rows).Error
	jsonObj(c, rows, err)
}
func (a *InboundController) addPackageProfile(c *gin.Context) {
	owner := packageUser(c)
	if owner == 0 {
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16384)
	var body struct {
		PortID    int    `json:"portId"`
		InboundID int    `json:"inboundId"`
		Name      string `json:"name"`
		SNI       string `json:"sni"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		jsonMsg(c, "Invalid package", err)
		return
	}
	body.Name = strings.TrimSpace(body.Name)
	body.SNI = strings.ToLower(strings.TrimSpace(body.SNI))
	if body.Name == "" || len(body.Name) > 256 {
		jsonMsg(c, "Invalid package", errors.New("package name must contain 1 to 256 bytes"))
		return
	}
	packageProfileMu.Lock()
	defer packageProfileMu.Unlock()
	db := database.GetDB()
	var port model.PackagePort
	if err := db.Where("id = ? AND user_id = ?", body.PortID, owner).First(&port).Error; err != nil {
		jsonMsg(c, "Public port unavailable", err)
		return
	}
	var ib model.Inbound
	if err := db.Where("id = ? AND user_id = ? AND node_id IS NULL", body.InboundID, owner).First(&ib).Error; err != nil {
		jsonMsg(c, "Inbound unavailable", err)
		return
	}
	if ib.Listen != "127.0.0.1" || ib.Protocol != "vless" || !strings.HasPrefix(ib.Tag, "nexa-pkg-") {
		jsonMsg(c, "Invalid package", errors.New("select a managed local package inbound"))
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
		Endpoints []struct {
			Dest   string `json:"dest"`
			Port   int    `json:"port"`
			Verify string `json:"verifyPeerCertByName"`
		} `json:"externalProxy"`
	}
	if err := json.Unmarshal([]byte(ib.StreamSettings), &stream); err != nil {
		jsonMsg(c, "Invalid stream", err)
		return
	}
	isTLS := (stream.Network == "tcp" || stream.Network == "raw") && stream.Security == "tls"
	if len(stream.Endpoints) != 1 || stream.Endpoints[0].Port != port.Port || ((!isTLS || stream.TLS.ServerName != body.SNI) && (stream.Network != "xhttp" || stream.HTTP.Host != body.SNI)) {
		jsonMsg(c, "Invalid package", errors.New("SNI and public port must match the saved inbound endpoint"))
		return
	}
	row := model.PackageProfile{UserID: owner, PortID: port.Id, Name: body.Name, SNI: body.SNI, InboundID: ib.Id}
	err := db.Where("user_id = ? AND port_id = ? AND name = ?", owner, port.Id, body.Name).FirstOrCreate(&row).Error
	if err != nil {
		jsonMsg(c, "Package save failed", err)
		return
	}
	if row.InboundID != ib.Id || row.SNI != body.SNI {
		jsonMsg(c, "Package name already used", errors.New("use a different name; existing clients are preserved"))
		return
	}
	groupID := fmt.Sprintf("nexa-package-%d-%d", owner, row.Id)
	groupName := groupID
	var hosts []model.Host
	if err = db.Where("group_id = ?", groupID).Find(&hosts).Error; err != nil {
		jsonMsg(c, "Host lookup failed", err)
		return
	}
	if len(hosts) == 0 {
		host := entity.HostGroup{GroupId: groupID, InboundIds: []int{ib.Id}, Hosts: []string{stream.Endpoints[0].Dest}, Remark: row.Name, Port: port.Port, Security: "none", Fingerprint: "chrome", HostHeader: stream.HTTP.Host, Path: stream.HTTP.Path}
		if isTLS {
			host.Security = "tls"
			host.Sni = body.SNI
			host.VerifyPeerCertByName = stream.Endpoints[0].Verify
			host.Alpn = []string{"h2", "http/1.1"}
		}
		svc := service.HostService{}
		if _, err = svc.AddHostGroup(&host); err != nil {
			jsonMsg(c, "Host creation failed; retry setup", err)
			return
		}
	}
	var group model.ClientGroup
	err = db.Where("name = ?", groupName).First(&group).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		err = a.clientService.CreateGroup(groupName, []string{groupID})
	}
	if err != nil {
		jsonMsg(c, "Client group creation failed; retry setup", err)
		return
	}
	err = db.Model(&row).Updates(map[string]any{"host_group_id": groupID, "client_group": groupName}).Error
	row.HostGroupID = groupID
	row.ClientGroup = groupName
	jsonObj(c, row, err)
}
func ownedPackage(c *gin.Context) (*model.PackageProfile, error) {
	owner := packageUser(c)
	if owner == 0 {
		return nil, errors.New("login required")
	}
	id, err := strconv.Atoi(c.Param("packageId"))
	if err != nil {
		return nil, errors.New("invalid package")
	}
	var row model.PackageProfile
	err = database.GetDB().Where("id = ? AND user_id = ?", id, owner).First(&row).Error
	return &row, err
}
func (a *InboundController) packageClients(c *gin.Context) {
	row, err := ownedPackage(c)
	if err != nil {
		jsonMsg(c, "Package unavailable", err)
		return
	}
	if row.ClientGroup == "" {
		jsonMsg(c, "Setup incomplete", errors.New("retry package setup first"))
		return
	}
	// Only return the selected logical package, even when the transport is shared.
	clients := []model.ClientRecord{}
	err = database.GetDB().Where("group_name = ?", row.ClientGroup).Order("id desc").Limit(500).Find(&clients).Error
	jsonObj(c, clients, err)
}
func (a *InboundController) addPackageClient(c *gin.Context) {
	row, err := ownedPackage(c)
	if err != nil {
		jsonMsg(c, "Package unavailable", err)
		return
	}
	if row.ClientGroup == "" || row.HostGroupID == "" {
		jsonMsg(c, "Setup incomplete", errors.New("retry package setup first"))
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16384)
	var body struct {
		Email      string `json:"email"`
		TotalGB    int64  `json:"totalGB"`
		ExpiryTime int64  `json:"expiryTime"`
	}
	if err = c.ShouldBindJSON(&body); err != nil {
		jsonMsg(c, "Invalid client", err)
		return
	}
	if body.TotalGB < 0 || body.ExpiryTime < 0 {
		jsonMsg(c, "Invalid limits", errors.New("quota and expiry must not be negative"))
		return
	}
	var ib model.Inbound
	if err = database.GetDB().Where("id = ? AND user_id = ?", row.InboundID, row.UserID).First(&ib).Error; err != nil {
		jsonMsg(c, "Inbound unavailable", err)
		return
	}
	var hosts []model.Host
	if err = database.GetDB().Where("group_id = ? AND inbound_id = ?", row.HostGroupID, row.InboundID).Find(&hosts).Error; err != nil || len(hosts) == 0 {
		jsonMsg(c, "Package host unavailable", errors.New("retry package setup"))
		return
	}
	ids := make([]int, len(hosts))
	for i, h := range hosts {
		ids[i] = h.Id
	}
	payload := service.ClientCreatePayload{InboundIds: []int{row.InboundID}, Client: model.Client{ID: uuid.NewString(), Email: strings.TrimSpace(body.Email), SubID: strings.ReplaceAll(uuid.NewString(), "-", ""), Enable: true, TotalGB: body.TotalGB, ExpiryTime: body.ExpiryTime, Group: row.ClientGroup, ClientHostRuleIds: ids}}
	restart, err := a.clientService.Create(&a.inboundService, &payload)
	if restart {
		a.xrayService.SetToNeedRestart()
	}
	if restart || err == nil {
		notifyClientsChanged()
	}
	jsonMsg(c, "Package client", err)
}

func (a *InboundController) checkPackagePort(c *gin.Context) {
	owner := packageUser(c)
	if owner == 0 {
		return
	}
	port, err := strconv.Atoi(c.Param("port"))
	if err != nil {
		jsonMsg(c, "Invalid port", err)
		return
	}
	var saved model.PackagePort
	if err = database.GetDB().Where("user_id = ? AND port = ?", owner, port).First(&saved).Error; err != nil {
		jsonMsg(c, "Public port unavailable", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	result, err := packagerouting.CheckPort(c.Request.Context(), port)
	jsonObj(c, result, err)
}
