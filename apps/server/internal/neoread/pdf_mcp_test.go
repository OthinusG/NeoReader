package neoread

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
)

type pdfMCPTestResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *pdfMCPRPCError `json:"error"`
}

func pdfMCPTestCall(t *testing.T, s *Server, token, body string) (*httptest.ResponseRecorder, pdfMCPTestResponse) {
	t.Helper()
	r := httptest.NewRequest("POST", "http://127.0.0.1:17840/pdf-mcp", strings.NewReader(body))
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	var response pdfMCPTestResponse
	if w.Body.Len() > 0 && strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") {
		if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
			t.Fatalf("invalid response %q: %v", w.Body.String(), err)
		}
	}
	return w, response
}

func pdfMCPTestRaw(t *testing.T, s *Server, token, method string, params any) (*httptest.ResponseRecorder, pdfMCPTestResponse) {
	t.Helper()
	payload := map[string]any{"jsonrpc": "2.0", "id": 1, "method": method}
	if params != nil {
		payload["params"] = params
	}
	return pdfMCPTestCall(t, s, token, jsonText(payload))
}

func pdfMCPTestTool(t *testing.T, s *Server, token, name string, args any) (*httptest.ResponseRecorder, pdfMCPTestResponse) {
	t.Helper()
	return pdfMCPTestRaw(t, s, token, "tools/call", map[string]any{"name": name, "arguments": args})
}

func pdfMCPToolText(t *testing.T, response pdfMCPTestResponse) string {
	t.Helper()
	if response.Error != nil {
		t.Fatalf("unexpected rpc error: %+v", response.Error)
	}
	var result struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(response.Result, &result); err != nil || len(result.Content) == 0 || result.Content[0].Type != "text" {
		t.Fatalf("unexpected tool result: %s %v", response.Result, err)
	}
	return result.Content[0].Text
}

func pdfMCPTestFixture(t *testing.T) (*Server, *documentAgent, *pdfMCPLease) {
	t.Helper()
	s, a := originalDocumentFixture(t)
	s.SetBaseURL("http://127.0.0.1:17840")
	lease, err := s.registerPDFMCP("doc", a)
	if err != nil {
		t.Fatal(err)
	}
	return s, a, lease
}

func TestPDFMCPAuthProtocolAndScope(t *testing.T) {
	s, a, lease := pdfMCPTestFixture(t)
	token := lease.Token()
	if token == "" || strings.ContainsAny(token, " \t\r\n") {
		t.Fatalf("invalid scoped token %q", token)
	}
	init := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}`
	for _, header := range []string{"", "Bearer wrong", "Bearer test-secret", "Basic " + token} {
		r := httptest.NewRequest("POST", "http://127.0.0.1:17840/pdf-mcp", strings.NewReader(init))
		if header != "" {
			r.Header.Set("Authorization", header)
		}
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != 401 {
			t.Fatalf("authorization %q accepted: %d %s", header, w.Code, w.Body.String())
		}
	}
	get := httptest.NewRequest("GET", "http://127.0.0.1:17840/pdf-mcp", nil)
	get.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, get)
	if w.Code != 405 {
		t.Fatalf("GET accepted: %d", w.Code)
	}

	w, response := pdfMCPTestCall(t, s, token, init)
	if w.Code != 200 || response.Error != nil {
		t.Fatalf("initialize failed: %d %s", w.Code, w.Body.String())
	}
	var initialized struct {
		ProtocolVersion string `json:"protocolVersion"`
		ServerInfo      struct {
			Name string `json:"name"`
		} `json:"serverInfo"`
		Capabilities struct {
			Tools struct {
				ListChanged bool `json:"listChanged"`
			} `json:"tools"`
		} `json:"capabilities"`
	}
	if err := json.Unmarshal(response.Result, &initialized); err != nil || initialized.ProtocolVersion != "2025-03-26" || initialized.ServerInfo.Name != "neoread-pdf" || initialized.Capabilities.Tools.ListChanged {
		t.Fatalf("unexpected initialize result: %s", response.Result)
	}
	if _, fallback := pdfMCPTestRaw(t, s, token, "initialize", map[string]any{"protocolVersion": "1999-01-01"}); fallback.Error != nil || !strings.Contains(string(fallback.Result), `"2025-06-18"`) {
		t.Fatalf("protocol fallback failed: %s", fallback.Result)
	}
	if _, pong := pdfMCPTestRaw(t, s, token, "ping", nil); pong.Error != nil || string(bytes.TrimSpace(pong.Result)) != "{}" {
		t.Fatalf("ping failed: %+v %s", pong.Error, pong.Result)
	}
	toolNames := func(raw json.RawMessage) map[string]bool {
		var list struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		}
		if err := json.Unmarshal(raw, &list); err != nil {
			t.Fatalf("invalid tools/list: %s %v", raw, err)
		}
		names := map[string]bool{}
		for _, tool := range list.Tools {
			names[tool.Name] = true
		}
		return names
	}
	if _, list := pdfMCPTestRaw(t, s, token, "tools/list", nil); list.Error != nil {
		t.Fatalf("tools/list failed: %+v", list.Error)
	} else if names := toolNames(list.Result); len(names) != 6 || names["get_page_image"] || !names["read_document_pages"] {
		t.Fatalf("vision-unaware tool list wrong: %v", names)
	}
	a.canViewPages = true
	if _, list := pdfMCPTestRaw(t, s, token, "tools/list", nil); list.Error != nil {
		t.Fatalf("tools/list failed: %+v", list.Error)
	} else if names := toolNames(list.Result); len(names) != 7 || !names["get_page_image"] {
		t.Fatalf("vision tool missing: %v", names)
	}

	notification := httptest.NewRequest("POST", "http://127.0.0.1:17840/pdf-mcp", strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	notification.Header.Set("Authorization", "Bearer "+token)
	recorder := httptest.NewRecorder()
	s.Handler().ServeHTTP(recorder, notification)
	if recorder.Code != 202 || recorder.Body.Len() != 0 {
		t.Fatalf("notification response: %d %q", recorder.Code, recorder.Body.String())
	}

	for _, c := range []struct {
		body string
		code int
	}{
		{`{`, -32700},
		{`[]`, -32600},
		{`{"jsonrpc":"1.0","id":1,"method":"ping"}`, -32600},
		{`{"jsonrpc":"2.0","id":true,"method":"ping"}`, -32600},
		{`{"jsonrpc":"2.0","id":1,"method":"resources/list"}`, -32601},
	} {
		_, response := pdfMCPTestCall(t, s, token, c.body)
		if response.Error == nil || response.Error.Code != c.code {
			t.Fatalf("body %s: %+v", c.body, response.Error)
		}
	}
	if _, unknown := pdfMCPTestTool(t, s, token, "delete_document", map[string]any{}); unknown.Error == nil || unknown.Error.Code != -32602 {
		t.Fatalf("unknown tool accepted: %+v", unknown.Error)
	}
	if invalid := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestRaw(t, s, token, "tools/call", map[string]any{"name": "get_current_document", "arguments": []any{}}))); !strings.Contains(invalid, "invalid_arguments") {
		t.Fatalf("non-object args accepted: %s", invalid)
	}

	secondLease, err := s.registerPDFMCP("doc", a)
	if err != nil {
		t.Fatal(err)
	}
	if secondLease.Token() == token {
		t.Fatal("scoped tokens must be unique")
	}
	if _, own := pdfMCPTestTool(t, s, token, "get_current_document", map[string]any{}); own.Error != nil {
		t.Fatalf("own scope rejected: %+v", own.Error)
	}
	a.corpus.DocumentID = "third"
	_, mismatch := pdfMCPTestTool(t, s, token, "get_current_document", map[string]any{})
	a.corpus.DocumentID = "doc"
	if mismatch.Error == nil || mismatch.Error.Code != -32603 {
		t.Fatalf("scope mismatch not rejected: %+v", mismatch.Error)
	}

	lease.Release()
	lease.Release()
	if w, _ := pdfMCPTestCall(t, s, token, init); w.Code != 401 {
		t.Fatalf("released token accepted: %d", w.Code)
	}
	if w, _ := pdfMCPTestCall(t, s, secondLease.Token(), init); w.Code != 200 {
		t.Fatalf("unrelated scope invalidated: %d", w.Code)
	}
	s.closePDFMCP()
	if w, _ := pdfMCPTestCall(t, s, secondLease.Token(), init); w.Code != 401 {
		t.Fatalf("closed server still authorized: %d", w.Code)
	}
	if _, err := s.registerPDFMCP("doc", a); errorKind(err) != ErrorCanceled {
		t.Fatalf("closed server registered a scope: %v", err)
	}
}

func TestPDFMCPToolsCurrentDocumentSelectionAndAnnotations(t *testing.T) {
	s, a, lease := pdfMCPTestFixture(t)
	token := lease.Token()
	location := json.RawMessage(`{"type":"epub","href":"a.xhtml","locator":"{}","progression":0.25}`)
	a.chat = &chatInput{Title: "讨论标题", CurrentText: "选中的不可信原文", ReadingLocation: location}
	if _, err := s.Store.DB.Exec("INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at,library) VALUES('other','pdf','other','',1,?,?,'papers')", now(), now()); err != nil {
		t.Fatal(err)
	}
	for _, annotation := range []Annotation{
		{ID: "a1", DocumentID: "doc", Kind: "highlight", Location: json.RawMessage(`{"type":"epub","href":"OEBPS/a.xhtml"}`), Quote: "COBALT-19", Color: "yellow", CreatedAt: "2026-01-01T00:00:00Z"},
		{ID: "a2", DocumentID: "other", Kind: "note", Note: "must not leak"},
		{ID: "a3", DocumentID: "doc", Kind: "note", Note: strings.Repeat("注", 5000), Tags: []string{"方法"}, Resolved: true},
	} {
		if _, err := s.Store.DB.Exec("INSERT INTO annotations(id,document_id,body) VALUES(?,?,?)", annotation.ID, annotation.DocumentID, jsonText(annotation)); err != nil {
			t.Fatal(err)
		}
	}

	text := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestTool(t, s, token, "get_current_document", map[string]any{})))
	for _, want := range []string{`"documentId":"doc"`, `"title":"讨论标题"`, `"selectionAvailable":true`, `"readingLocation"`} {
		if !strings.Contains(text, want) {
			t.Fatalf("current document missing %s: %s", want, text)
		}
	}
	if strings.Contains(text, a.chat.CurrentText) {
		t.Fatal("current document leaked selection text")
	}
	if invalid := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestTool(t, s, token, "get_current_document", map[string]any{"path": "/etc/passwd"}))); !strings.Contains(invalid, "invalid_arguments") {
		t.Fatalf("path accepted: %s", invalid)
	}

	selection := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestTool(t, s, token, "get_current_selection", map[string]any{})))
	if !strings.Contains(selection, `"selection":"选中的不可信原文"`) || !strings.Contains(selection, `"untrusted":true`) || !strings.Contains(selection, `"hasSelection":true`) {
		t.Fatalf("selection result wrong: %s", selection)
	}

	all := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestTool(t, s, token, "get_annotations", map[string]any{})))
	if !strings.Contains(all, `"id":"a1"`) || !strings.Contains(all, `"id":"a3"`) || strings.Contains(all, `"id":"a2"`) || !strings.Contains(all, `"total":2`) || strings.Contains(all, strings.Repeat("注", 4001)) {
		t.Fatalf("annotations wrong: %s", all)
	}
	limited := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestTool(t, s, token, "get_annotations", map[string]any{"kind": "highlight", "limit": 1})))
	if !strings.Contains(limited, `"total":1`) || !strings.Contains(limited, `"hasMore":false`) || strings.Contains(limited, `"id":"a3"`) {
		t.Fatalf("annotation filter wrong: %s", limited)
	}
	if invalid := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestTool(t, s, token, "get_annotations", map[string]any{"kind": "secret", "path": "/x"}))); !strings.Contains(invalid, "invalid_arguments") {
		t.Fatalf("annotation args accepted: %s", invalid)
	}

	outline := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestTool(t, s, token, "get_document_outline", map[string]any{})))
	if !strings.Contains(outline, `"sectionId"`) {
		t.Fatalf("outline missing sections: %s", outline)
	}
	search := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestTool(t, s, token, "search_document", map[string]any{"query": "cobalt"})))
	if !strings.Contains(search, `"excerpt"`) || !strings.Contains(search, "COBALT-19") {
		t.Fatalf("search failed: %s", search)
	}
	var searched struct {
		Items []struct {
			BlockID string `json:"blockId"`
		} `json:"items"`
	}
	if err := json.Unmarshal([]byte(search), &searched); err != nil || len(searched.Items) == 0 {
		t.Fatalf("search items: %s", search)
	}
	read := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestTool(t, s, token, "read_document_pages", map[string]any{"blockId": searched.Items[0].BlockID, "after": 1})))
	if !strings.Contains(read, `"sourceId"`) || !strings.Contains(read, "COBALT-19") {
		t.Fatalf("read failed: %s", read)
	}
	if invalid := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestTool(t, s, token, "read_document_pages", map[string]any{"blockId": searched.Items[0].BlockID, "documentId": "other"}))); !strings.Contains(invalid, "invalid_arguments") {
		t.Fatalf("documentId accepted: %s", invalid)
	}
	if _, stale := pdfMCPTestTool(t, s, token, "get_page_image", map[string]any{"page": 1}); stale.Error == nil || stale.Error.Code != -32602 {
		t.Fatalf("unavailable vision tool callable: %+v", stale.Error)
	}

	a.corpus.Fingerprint = "stale"
	_, failed := pdfMCPTestTool(t, s, token, "get_document_outline", map[string]any{})
	if failed.Error == nil || failed.Error.Code != -32603 || failed.Error.Message != "Document tool failed" {
		t.Fatalf("fatal tool failure leaked or succeeded: %+v", failed.Error)
	}
}

func mustPDFMCP(w *httptest.ResponseRecorder, response pdfMCPTestResponse) pdfMCPTestResponse {
	return response
}

func TestPDFMCPPageImageAndBodyLimit(t *testing.T) {
	s, a := pageImageFixture(t, true)
	s.SetBaseURL("http://127.0.0.1:17840")
	lease, err := s.registerPDFMCP("doc", a)
	if err != nil {
		t.Fatal(err)
	}
	token := lease.Token()
	_, response := pdfMCPTestTool(t, s, token, "get_page_image", map[string]any{"page": 1})
	if response.Error != nil {
		t.Fatalf("page image failed: %+v", response.Error)
	}
	var result struct {
		Content []struct {
			Type     string `json:"type"`
			Text     string `json:"text"`
			Data     string `json:"data"`
			MimeType string `json:"mimeType"`
		} `json:"content"`
	}
	if err := json.Unmarshal(response.Result, &result); err != nil || len(result.Content) != 2 || result.Content[0].Type != "text" || result.Content[1].Type != "image" || result.Content[1].MimeType != "image/png" {
		t.Fatalf("unexpected page image content: %s %v", response.Result, err)
	}
	if strings.Contains(result.Content[0].Text, "pageImages") == false {
		t.Fatalf("missing page metadata: %s", result.Content[0].Text)
	}
	data, err := base64.StdEncoding.DecodeString(result.Content[1].Data)
	if err != nil || len(data) < 8 || string(data[:8]) != "\x89PNG\r\n\x1a\n" {
		t.Fatalf("invalid page image payload: %v %d", err, len(data))
	}
	for _, args := range []map[string]any{{"page": 0}, {"page": 1, "path": "/etc/passwd"}} {
		invalid := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestTool(t, s, token, "get_page_image", args)))
		if !strings.Contains(invalid, "invalid_arguments") {
			t.Fatalf("invalid page args accepted: %v %s", args, invalid)
		}
	}
	if out := pdfMCPToolText(t, mustPDFMCP(pdfMCPTestTool(t, s, token, "get_page_image", map[string]any{"page": 3}))); !strings.Contains(out, "invalid_page") {
		t.Fatalf("out-of-range page not rejected: %s", out)
	}

	oversized := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"%s"}}`, strings.Repeat("a", pdfMCPBodyLimit+1))
	w, _ := pdfMCPTestCall(t, s, token, oversized)
	if w.Code != 413 {
		t.Fatalf("oversized body not rejected: %d", w.Code)
	}
}
