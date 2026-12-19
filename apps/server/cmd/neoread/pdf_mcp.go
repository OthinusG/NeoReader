package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
	"unicode/utf8"
)

const pdfMCPBridgeLineLimit = 1 << 20
const pdfMCPBridgeResponseLimit = 32 << 20

type pdfMCPBridgeError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type pdfMCPBridgeResponse struct {
	JSONRPC string            `json:"jsonrpc"`
	ID      json.RawMessage   `json:"id"`
	Error   pdfMCPBridgeError `json:"error"`
}

func pdfMCPBridgeEndpoint(raw string) (string, bool) {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	if raw == "" || len(raw) > 2048 || strings.ContainsAny(raw, "\r\n\x00") {
		return "", false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.Opaque != "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" || u.Host == "" {
		return "", false
	}
	host := strings.ToLower(u.Hostname())
	loopback := host == "localhost"
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		loopback = true
	}
	if !loopback || len(u.Port()) > 5 {
		return "", false
	}
	return raw + "/pdf-mcp", true
}

func pdfMCPBridgeConfig() (endpoint, token string, err error) {
	base := os.Getenv("NEOREAD_MCP_URL")
	token = os.Getenv("NEOREAD_MCP_TOKEN")
	documentID := os.Getenv("NEOREAD_MCP_DOCUMENT_ID")
	if strings.TrimSpace(base) == "" || token == "" || strings.TrimSpace(documentID) == "" {
		return "", "", usageError("PDF MCP 运行环境无效")
	}
	if len(token) > 4096 || strings.TrimSpace(token) != token || strings.ContainsAny(token, "\r\n\x00") {
		return "", "", usageError("PDF MCP 运行环境无效")
	}
	if len(documentID) > 256 || !utf8.ValidString(documentID) || strings.ContainsAny(documentID, "\r\n\x00") {
		return "", "", usageError("PDF MCP 运行环境无效")
	}
	endpoint, ok := pdfMCPBridgeEndpoint(base)
	if !ok {
		return "", "", usageError("PDF MCP 运行环境无效")
	}
	return endpoint, token, nil
}

func readPDFMCPBridgeLine(reader *bufio.Reader, limit int) (line []byte, tooLong bool, err error) {
	for {
		part, readErr := reader.ReadSlice('\n')
		if !tooLong {
			if len(line)+len(part) > limit {
				tooLong = true
				line = nil
			} else {
				line = append(line, part...)
			}
		}
		if readErr == bufio.ErrBufferFull {
			continue
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				if !tooLong && len(line) == 0 {
					return nil, false, io.EOF
				}
				return line, tooLong, io.EOF
			}
			return nil, tooLong, readErr
		}
		return line, tooLong, nil
	}
}

func pdfMCPBridgeRequestID(payload []byte) json.RawMessage {
	var request struct {
		ID json.RawMessage `json:"id"`
	}
	if json.Unmarshal(payload, &request) != nil {
		return nil
	}
	value := bytes.TrimSpace(request.ID)
	if len(value) == 0 {
		return nil
	}
	if bytes.Equal(value, []byte("null")) {
		return append(json.RawMessage(nil), value...)
	}
	if value[0] == '"' {
		var text string
		if json.Unmarshal(value, &text) == nil {
			return append(json.RawMessage(nil), value...)
		}
		return nil
	}
	var number json.Number
	decoder := json.NewDecoder(bytes.NewReader(value))
	decoder.UseNumber()
	if decoder.Decode(&number) != nil {
		return nil
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF {
		return nil
	}
	return append(json.RawMessage(nil), value...)
}

func writePDFMCPBridgeError(out io.Writer, id json.RawMessage, code int, message string) error {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	payload, err := json.Marshal(pdfMCPBridgeResponse{JSONRPC: "2.0", ID: id, Error: pdfMCPBridgeError{Code: code, Message: message}})
	if err != nil {
		return err
	}
	_, err = out.Write(append(payload, '\n'))
	return err
}

func pdfMCPBridgeClient() *http.Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           dialer.DialContext,
		MaxIdleConns:          1,
		MaxIdleConnsPerHost:   1,
		IdleConnTimeout:       30 * time.Second,
		DisableCompression:    true,
		ResponseHeaderTimeout: 5 * time.Minute,
	}
	return &http.Client{
		Transport: transport,
		Timeout:   5*time.Minute + 30*time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func forwardPDFMCPBridgeRequest(ctx context.Context, client *http.Client, endpoint, token string, payload []byte, out io.Writer) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return writePDFMCPBridgeError(out, nil, -32000, "PDF MCP 请求失败")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return writePDFMCPBridgeError(out, pdfMCPBridgeRequestID(payload), -32000, "PDF MCP 请求失败")
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, pdfMCPBridgeResponseLimit+1))
	if readErr != nil || len(body) > pdfMCPBridgeResponseLimit {
		return writePDFMCPBridgeError(out, pdfMCPBridgeRequestID(payload), -32000, "PDF MCP 响应无效")
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		code, message := -32000, "PDF MCP 请求失败"
		if resp.StatusCode == http.StatusUnauthorized {
			code, message = -32001, "PDF MCP 授权无效"
		} else if resp.StatusCode == http.StatusRequestEntityTooLarge {
			message = "PDF MCP 请求过大"
		}
		return writePDFMCPBridgeError(out, pdfMCPBridgeRequestID(payload), code, message)
	}
	body = bytes.TrimSpace(body)
	if len(body) == 0 {
		return nil
	}
	if !json.Valid(body) {
		return writePDFMCPBridgeError(out, pdfMCPBridgeRequestID(payload), -32000, "PDF MCP 响应无效")
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, body); err != nil {
		return writePDFMCPBridgeError(out, pdfMCPBridgeRequestID(payload), -32000, "PDF MCP 响应无效")
	}
	_, err = out.Write(append(compact.Bytes(), '\n'))
	return err
}

func runPDFMCP(args []string, in io.Reader, out io.Writer) error {
	if len(args) != 0 {
		return usageError("pdf-mcp 不接受参数")
	}
	endpoint, token, err := pdfMCPBridgeConfig()
	if err != nil {
		return err
	}
	client := pdfMCPBridgeClient()
	defer client.CloseIdleConnections()
	reader := bufio.NewReaderSize(in, 64<<10)
	writer := bufio.NewWriterSize(out, 64<<10)
	for {
		line, tooLong, readErr := readPDFMCPBridgeLine(reader, pdfMCPBridgeLineLimit)
		if tooLong {
			if err := writePDFMCPBridgeError(writer, nil, -32600, "Request too large"); err != nil {
				return err
			}
			if err := writer.Flush(); err != nil {
				return err
			}
		} else if payload := bytes.TrimSpace(line); len(payload) > 0 {
			if err := forwardPDFMCPBridgeRequest(context.Background(), client, endpoint, token, payload, writer); err != nil {
				return err
			}
			if err := writer.Flush(); err != nil {
				return err
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return readErr
		}
	}
	return writer.Flush()
}
