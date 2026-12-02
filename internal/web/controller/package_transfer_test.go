package controller

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"github.com/gin-gonic/gin"
	"github.com/mhsanaei/3x-ui/v3/internal/database"
	"github.com/mhsanaei/3x-ui/v3/internal/database/dbtest"
	"github.com/mhsanaei/3x-ui/v3/internal/database/model"
	"github.com/mhsanaei/3x-ui/v3/internal/packagerouting"
	"github.com/mhsanaei/3x-ui/v3/internal/web/runtime"
	"github.com/mhsanaei/3x-ui/v3/internal/web/session"
	"math/big"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPackageTransferRetrySharedProfilesAndSecretFreeExport(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	t.Setenv("XUI_DB_FOLDER", dir)
	dbtest.InitDB(t, filepath.Join(dir, "panel.db"))
	prev := runtime.GetManager()
	runtime.SetManager(runtime.NewManager(runtime.LocalDeps{APIPort: func() int { return 0 }, SetNeedRestart: func() {}}))
	t.Cleanup(func() { runtime.SetManager(prev) })
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "target.example.com"}, DNSNames: []string{"target.example.com"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, _ := x509.MarshalECPrivateKey(key)
	certPath, keyPath := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	if err = os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0600); err != nil {
		t.Fatal(err)
	}
	template := model.Inbound{UserId: 1, Protocol: "vless", Port: 12000, Settings: `{"clients":[],"decryption":"none"}`, StreamSettings: fmt.Sprintf(`{"network":"tcp","security":"tls","tlsSettings":{"serverName":"target.example.com","certificates":[{"certificateFile":%q,"keyFile":%q}]}}`, certPath, keyPath)}
	if err = database.GetDB().Create(&template).Error; err != nil {
		t.Fatal(err)
	}
	input := packageImportInput{Manifest: packageManifest{Version: 1, Packages: []portablePackage{
		{Key: "a", SourceInboundID: 7, SourceProfileID: 9, Name: "Plan A", PublicPort: 443, SNI: "zoom.us", Transport: "tcp"},
		{Key: "b", SourceInboundID: 7, SourceProfileID: 10, Name: "Plan B", PublicPort: 443, SNI: "zoom.us", Transport: "tcp"},
		{Key: "c", SourceInboundID: 8, SourceProfileID: 11, Name: "Plan C", PublicPort: 443, SNI: "netflix.com", Transport: "tcp"},
	}}, Address: "target.example.com", VerifyName: "target.example.com", TemplateID: template.Id, StartPort: 12000}
	a := &InboundController{}
	plan, err := a.planPackageImport(1, input)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Routes) != 2 || plan.Routes[0].InternalPort != 12001 {
		t.Fatalf("bad allocation: %+v", plan.Routes)
	}
	if _, err = a.planPackageImport(2, input); err == nil {
		t.Fatal("cross-owner template accepted")
	}
	bad := input
	bad.Manifest = packageManifest{Version: 1, Packages: append([]portablePackage(nil), input.Manifest.Packages...)}
	bad.Manifest.Packages[0].PublicPort = 22
	if _, err = a.planPackageImport(1, bad); err == nil {
		t.Fatal("SSH port accepted")
	}
	engine := gin.New()
	engine.Use(func(c *gin.Context) { session.SetAPIAuthUser(c, &model.User{Id: 1}) })
	engine.POST("/import", a.importPackageSetup)
	engine.GET("/export", a.exportPackageSetup)
	call := func(method, path string, input any) string {
		raw, _ := json.Marshal(input)
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(string(raw)))
		req.Header.Set("Content-Type", "application/json")
		engine.ServeHTTP(w, req)
		return w.Body.String()
	}
	original := applyPackageTransferRoutes
	t.Cleanup(func() { applyPackageTransferRoutes = original })
	applyPackageTransferRoutes = func(context.Context, packagerouting.Request) (json.RawMessage, error) {
		return nil, errors.New("helper unavailable")
	}
	input.PlanToken = plan.PlanToken
	failed := call("POST", "/import", input)
	if !strings.Contains(failed, "helper unavailable") {
		t.Fatal(failed)
	}
	var drafts []model.Inbound
	database.GetDB().Where("tag LIKE ?", "nexa-pkg-%").Find(&drafts)
	if len(drafts) != 2 {
		t.Fatalf("draft count: %d / %s", len(drafts), failed)
	}
	for _, draft := range drafts {
		if draft.Enable {
			t.Fatal("enabled before routing success")
		}
	}
	resumed, err := a.planPackageImport(1, input)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range resumed.Routes {
		if r.ExistingID == 0 {
			t.Fatal("draft not reused")
		}
	}
	applyPackageTransferRoutes = func(_ context.Context, r packagerouting.Request) (json.RawMessage, error) {
		if len(r.Routes) != 2 {
			t.Fatal(r)
		}
		return json.RawMessage(`{"applied":true}`), nil
	}
	input.PlanToken = resumed.PlanToken
	success := call("POST", "/import", input)
	if !strings.Contains(success, `"complete":true`) {
		t.Fatal(success)
	}
	var count int64
	database.GetDB().Model(&model.PackageProfile{}).Count(&count)
	if count != 3 {
		t.Fatal(count)
	}
	again, err := a.planPackageImport(1, input)
	if err != nil {
		t.Fatal(err)
	}
	input.PlanToken = again.PlanToken
	if got := call("POST", "/import", input); !strings.Contains(got, `"complete":true`) {
		t.Fatal(got)
	}
	database.GetDB().Model(&model.PackageProfile{}).Count(&count)
	if count != 3 {
		t.Fatal("retry duplicated profiles")
	}
	exported := call("GET", "/export", nil)
	if strings.Contains(exported, "certificateFile") || strings.Contains(exported, "key.pem") || strings.Contains(exported, "clients") || !strings.Contains(exported, "Plan B") {
		t.Fatal(exported)
	}
}
