package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func pdfMCPBridgeEnv(t *testing.T, base, token, documentID string) {
	t.Helper()
	t.Setenv("NEOREAD_MCP_URL", base)
	t.Setenv("NEOREAD_MCP_TOKEN", token)
	t.Setenv("NEOREAD_MCP_DOCUMENT_ID", documentID)
}

func TestPDFMCPBridgeEndpointAndConfig(t *testing.T) {
	for _, raw := range []string{
		"", "https://127.0.0.1:17840", "http://example.com:17840", "http://127.0.0.1:17840/path",
		"http://127.0.0.1:17840?x=1", "http://user@127.0.0.1:17840", "http://127.0.0.1:17840#frag",
		"http://127.0.0.1:17840\n/x", "http://127.0.0.1:123456",
	} {
		if _, ok := pdfMCPBridgeEndpoint(raw); ok {
			t.Fatalf("endpoint %q accepted", raw)
		}
	}
	for raw, want := range map[string]string{
		"http://127.0.0.1:17840":  "http://127.0.0.1:17840/pdf-mcp",
		"http://localhost:17840/": "http://localhost:17840/pdf-mcp",
		"http://[::1]:17840":      "http://[::1]:17840/pdf-mcp",
	} {
		if got, ok := pdfMCPBridgeEndpoint(raw); !ok || got != want {
			t.Fatalf("endpoint %q => %q %v, want %q", raw, got, ok, want)
		}
	}

	pdfMCPBridgeEnv(t, "http://127.0.0.1:17840", "bridge-token", "doc")
	if endpoint, token, err := pdfMCPBridgeConfig(); err != nil || endpoint != "http://127.0.0.1:17840/pdf-mcp" || token != "bridge-token" {
		t.Fatalf("valid config failed: %q %q %v", endpoint, token, err)
	}
	for _, testCase := range []struct {
		base, token, documentID string
	}{
		{"", "token", "doc"},
		{"http://127.0.0.1:17840", "", "doc"},
		{"http://127.0.0.1:17840", " token", "doc"},
		{"http://127.0.0.1:17840", "tok\nen", "doc"},
		{"http://127.0.0.1:17840", "token", ""},
		{"http://127.0.0.1:17840", "token", "doc\n"},
		{"http://127.0.0.1:17840", "token", strings.Repeat("x", 257)},
	} {
		pdfMCPBridgeEnv(t, testCase.base, testCase.token, testCase.documentID)
		if _, _, err := pdfMCPBridgeConfig(); err == nil {
			t.Fatalf("invalid config accepted: %+v", testCase)
		}
	}
}

func TestPDFMCPBridgeForwardsRequests(t *testing.T) {
	var auths, types []string
	responses := []string{
		"{\n  \"jsonrpc\": \"2.0\",\n  \"id\": 1,\n  \"result\": {\"ok\": true}\n}",
		"",
		"{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}",
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/pdf-mcp" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		auths = append(auths, r.Header.Get("Authorization"))
		types = append(types, r.Header.Get("Content-Type"))
		body, _ := io.ReadAll(r.Body)
		if !json.Valid(body) {
			t.Errorf("forwarded invalid JSON: %q", body)
		}
		response := responses[len(auths)-1]
		if response != "" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, response)
		}
	}))
	defer server.Close()
	pdfMCPBridgeEnv(t, server.URL, "bridge-token", "doc")

	input := "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n" +
		"\n" +
		strings.Repeat("x", pdfMCPBridgeLineLimit+10) + "\n" +
		"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n" +
		"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}\n"
	var out strings.Builder
	if err := runPDFMCP(nil, strings.NewReader(input), &out); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n")
	if len(lines) != 3 {
		t.Fatalf("unexpected bridge output %q", out.String())
	}
	if lines[0] != `{"jsonrpc":"2.0","id":1,"result":{"ok":true}}` || lines[2] != `{"jsonrpc":"2.0","id":2,"result":{}}` {
		t.Fatalf("responses not compacted: %q", lines)
	}
	var tooLarge pdfMCPBridgeResponse
	if err := json.Unmarshal([]byte(lines[1]), &tooLarge); err != nil || tooLarge.Error.Code != -32600 || string(tooLarge.ID) != "null" {
		t.Fatalf("oversized line response wrong: %q %v", lines[1], err)
	}
	if len(auths) != 3 {
		t.Fatalf("forwarded requests: %d", len(auths))
	}
	for _, auth := range auths {
		if auth != "Bearer bridge-token" {
			t.Fatalf("authorization headers wrong: %v", auths)
		}
	}
	for _, contentType := range types {
		if contentType != "application/json" {
			t.Fatalf("content type %q", contentType)
		}
	}
}

func TestPDFMCPBridgeHTTPAndResponseErrors(t *testing.T) {
	for _, testCase := range []struct {
		status int
		body   string
		code   int
		want   string
	}{
		{http.StatusUnauthorized, "", -32001, "PDF MCP 授权无效"},
		{http.StatusRequestEntityTooLarge, "", -32000, "PDF MCP 请求过大"},
		{http.StatusInternalServerError, "", -32000, "PDF MCP 请求失败"},
		{http.StatusOK, "not json", -32000, "PDF MCP 响应无效"},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(testCase.status)
			_, _ = io.WriteString(w, testCase.body)
		}))
		pdfMCPBridgeEnv(t, server.URL, "secret-token", "doc")
		var out strings.Builder
		if err := runPDFMCP(nil, strings.NewReader(`{"jsonrpc":"2.0","id":"req-1","method":"ping"}`+"\n"), &out); err != nil {
			server.Close()
			t.Fatal(err)
		}
		server.Close()
		var response pdfMCPBridgeResponse
		if err := json.Unmarshal([]byte(strings.TrimSpace(out.String())), &response); err != nil || response.Error.Code != testCase.code || response.Error.Message != testCase.want || string(response.ID) != `"req-1"` {
			t.Fatalf("status %d produced %q %v", testCase.status, out.String(), err)
		}
		if strings.Contains(out.String(), "secret-token") {
			t.Fatal("bridge output leaked the token")
		}
	}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, strings.Repeat(" ", pdfMCPBridgeResponseLimit+1))
	}))
	defer server.Close()
	pdfMCPBridgeEnv(t, server.URL, "bridge-token", "doc")
	var out strings.Builder
	if err := runPDFMCP(nil, strings.NewReader(`{"jsonrpc":"2.0","id":3,"method":"ping"}`+"\n"), &out); err != nil {
		t.Fatal(err)
	}
	var response pdfMCPBridgeResponse
	if err := json.Unmarshal([]byte(strings.TrimSpace(out.String())), &response); err != nil || response.Error.Code != -32000 || string(response.ID) != "3" {
		t.Fatalf("oversized response not rejected: %q %v", out.String(), err)
	}
}

func TestPDFMCPBridgeRejectsArgumentsAndInvalidEnv(t *testing.T) {
	if err := runPDFMCP([]string{"extra"}, strings.NewReader(""), io.Discard); err == nil {
		t.Fatal("arguments accepted")
	}
	pdfMCPBridgeEnv(t, "http://example.com", "token", "doc")
	if err := runPDFMCP(nil, strings.NewReader(""), io.Discard); err == nil {
		t.Fatal("non-loopback endpoint accepted")
	}
}
