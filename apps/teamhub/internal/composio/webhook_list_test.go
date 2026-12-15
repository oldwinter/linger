package composio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
)

func newWebhookListTestClient(t *testing.T, server *httptest.Server, toolkit string) *Client {
	t.Helper()
	client, err := New(Config{
		BaseURL:        server.URL,
		APIKey:         "synthetic",
		EnvironmentKey: "test",
		HTTPClient:     server.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	client.SetConnectionAuthority(func(context.Context, string) (ConnectionBinding, error) {
		return ConnectionBinding{
			UserID:       client.UserIDForAccount("acct_1"),
			ToolkitSlug:  toolkit,
			AuthConfigID: "ac_" + toolkit,
		}, nil
	})
	return client
}

func TestGitHubWebhookListFullPaginationAndTruncationFailClosed(t *testing.T) {
	t.Parallel()

	t.Run("traverses more than 5 pages without Link header and finds page-7 hook", func(t *testing.T) {
		t.Parallel()
		const totalPages = 7
		const perPage = 3
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				Endpoint string `json:"endpoint"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			parsed, _ := url.Parse(req.Endpoint)
			page, _ := strconv.Atoi(parsed.Query().Get("page"))
			items := make([]map[string]any, 0, perPage)
			count := perPage
			if page == totalPages {
				count = 1
			}
			for i := 0; i < count; i++ {
				id := int64((page-1)*perPage + i + 1)
				items = append(items, map[string]any{
					"id":     id,
					"active": true,
					"events": []string{"pull_request"},
					"config": map[string]any{"url": fmt.Sprintf("https://hub.example.test/hooks/v1/wh_%d", id)},
				})
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusOK, "data": items})
		}))
		defer server.Close()

		client := newWebhookListTestClient(t, server, "github")
		hooks, err := client.listGitHubRepoWebhooks(context.Background(), "ca_gh_1", "acme", "repo", perPage, 10)
		if err != nil {
			t.Fatalf("listGitHubRepoWebhooks 7 pages: %v", err)
		}
		wantTotal := (totalPages-1)*perPage + 1
		if len(hooks) != wantTotal {
			t.Fatalf("got %d hooks, want %d", len(hooks), wantTotal)
		}
		last := hooks[len(hooks)-1]
		if last.ID != strconv.Itoa(wantTotal) || last.ConfigURL != fmt.Sprintf("https://hub.example.test/hooks/v1/wh_%d", wantTotal) {
			t.Fatalf("unexpected page-7 hook: %+v", last)
		}
	})

	t.Run("follows Link rel=next even when server enforces smaller page size than per_page", func(t *testing.T) {
		t.Parallel()
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				Endpoint string `json:"endpoint"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			parsed, _ := url.Parse(req.Endpoint)
			page, _ := strconv.Atoi(parsed.Query().Get("page"))
			headers := map[string]string{}
			var items []map[string]any
			if page == 1 {
				headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=100&page=2>; rel="next", <https://api.github.com/repos/acme/repo/hooks?per_page=100&page=2>; rel="last"`
				items = []map[string]any{{
					"id": 101, "active": true, "events": []string{"pull_request"},
					"config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_101"},
				}}
			} else {
				headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=100&page=1>; rel="prev"`
				items = []map[string]any{{
					"id": 202, "active": true, "events": []string{"pull_request"},
					"config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_202"},
				}}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusOK, "headers": headers, "data": items})
		}))
		defer server.Close()

		client := newWebhookListTestClient(t, server, "github")
		hooks, err := client.ListGitHubRepoWebhooks(context.Background(), "ca_gh_1", "acme", "repo")
		if err != nil {
			t.Fatalf("ListGitHubRepoWebhooks with Link rel=next: %v", err)
		}
		if len(hooks) != 2 || hooks[0].ID != "101" || hooks[1].ID != "202" {
			t.Fatalf("unexpected hooks: %+v", hooks)
		}
	})

	t.Run("fails closed with ErrWebhookListTruncated on page cap, invalid Link, or cycle", func(t *testing.T) {
		t.Parallel()
		for _, mode := range []string{
			"cap_full_page",
			"cap_link_next",
			"bad_link_path",
			"cycle",
			"short_page_missing_angle_rel_next",
			"short_page_missing_angle_quoted_rel_next",
			"short_page_unclosed_angle_rel_next",
			"prev_then_malformed_next",
			"next_missing_pagination_param",
			"next_non_numeric_page",
		} {
			t.Run(mode, func(t *testing.T) {
				t.Parallel()
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					var req struct {
						Endpoint string `json:"endpoint"`
					}
					_ = json.NewDecoder(r.Body).Decode(&req)
					parsed, _ := url.Parse(req.Endpoint)
					page, _ := strconv.Atoi(parsed.Query().Get("page"))
					headers := map[string]string{}
					items := []map[string]any{
						{"id": int64(page*10 + 1), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_a"}},
						{"id": int64(page*10 + 2), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_b"}},
					}
					switch mode {
					case "cap_link_next":
						headers["Link"] = fmt.Sprintf(`<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=%d>; rel="next"`, page+1)
						items = items[:1]
					case "bad_link_path":
						headers["Link"] = `<https://evil.example/other/path?page=2>; rel="next"`
						items = items[:1]
					case "cycle":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=1>; rel="next"`
						items = items[:1]
					case "short_page_missing_angle_rel_next":
						headers["Link"] = `https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2; rel=next`
						items = items[:1]
					case "short_page_missing_angle_quoted_rel_next":
						headers["Link"] = `https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2; rel="next"`
						items = items[:1]
					case "short_page_unclosed_angle_rel_next":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2; rel="next"`
						items = items[:1]
					case "prev_then_malformed_next":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=1>; rel="prev", https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2; rel=next`
						items = items[:1]
					case "next_missing_pagination_param":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?foo=bar>; rel="next"`
						items = items[:1]
					case "next_non_numeric_page":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?page=abc>; rel="next"`
						items = items[:1]
					}
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusOK, "headers": headers, "data": items})
				}))
				defer server.Close()

				client := newWebhookListTestClient(t, server, "github")
				hooks, err := client.listGitHubRepoWebhooks(context.Background(), "ca_gh_1", "acme", "repo", 2, 3)
				if !errors.Is(err, ErrWebhookListTruncated) {
					t.Fatalf("mode %s: err=%v hooks=%+v, want ErrWebhookListTruncated", mode, err, hooks)
				}
				if hooks != nil {
					t.Fatalf("mode %s: truncated list must not return partial hooks: %+v", mode, hooks)
				}
			})
		}
	})
}

func TestLinearWebhookListFullPaginationAndTruncationFailClosed(t *testing.T) {
	t.Parallel()

	t.Run("traverses more than 5 pages and finds page-7 Linear webhook", func(t *testing.T) {
		t.Parallel()
		const totalPages = 7
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				Body json.RawMessage `json:"body"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			var gql struct {
				Variables map[string]any `json:"variables"`
			}
			_ = json.Unmarshal(req.Body, &gql)
			page := 1
			if after, ok := gql.Variables["after"].(string); ok && strings.HasPrefix(after, "cur_") {
				n, _ := strconv.Atoi(strings.TrimPrefix(after, "cur_"))
				page = n + 1
			}
			hasNext := page < totalPages
			endCursor := ""
			if hasNext {
				endCursor = fmt.Sprintf("cur_%d", page)
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": http.StatusOK,
				"data": map[string]any{
					"data": map[string]any{
						"webhooks": map[string]any{
							"nodes": []any{
								map[string]any{
									"id":      fmt.Sprintf("lin_wh_%d", page),
									"label":   "Managed Linear",
									"url":     fmt.Sprintf("https://hub.example.test/hooks/v1/wh_lin_%d", page),
									"enabled": true,
								},
							},
							"pageInfo": map[string]any{
								"hasNextPage": hasNext,
								"endCursor":   endCursor,
							},
						},
					},
				},
			})
		}))
		defer server.Close()

		client := newWebhookListTestClient(t, server, "linear")
		hooks, err := client.ListLinearWebhooks(context.Background(), "ca_lin_1")
		if err != nil {
			t.Fatalf("ListLinearWebhooks 7 pages: %v", err)
		}
		if len(hooks) != totalPages || hooks[totalPages-1].ID != "lin_wh_7" {
			t.Fatalf("unexpected Linear hooks across 7 pages: %+v", hooks)
		}
	})

	t.Run("fails closed with ErrWebhookListTruncated on missing or malformed pageInfo, missing endCursor, cursor cycle, or page cap", func(t *testing.T) {
		t.Parallel()
		for _, mode := range []string{
			"missing_cursor",
			"cursor_cycle",
			"page_cap",
			"missing_page_info",
			"null_page_info",
			"missing_has_next_page",
			"null_has_next_page",
			"non_bool_has_next_page",
			"missing_webhooks",
			"null_nodes",
		} {
			t.Run(mode, func(t *testing.T) {
				t.Parallel()
				reqNum := 0
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					reqNum++
					endCursor := fmt.Sprintf("cur_%d", reqNum)
					webhooksPayload := map[string]any{
						"nodes": []any{
							map[string]any{
								"id":      fmt.Sprintf("lin_wh_%d", reqNum),
								"label":   "Managed Linear",
								"url":     "https://hub.example.test/hooks/v1/wh_other",
								"enabled": true,
							},
						},
						"pageInfo": map[string]any{
							"hasNextPage": true,
							"endCursor":   endCursor,
						},
					}
					dataPayload := map[string]any{"webhooks": webhooksPayload}
					switch mode {
					case "missing_cursor":
						webhooksPayload["pageInfo"] = map[string]any{"hasNextPage": true, "endCursor": ""}
					case "cursor_cycle":
						webhooksPayload["pageInfo"] = map[string]any{"hasNextPage": true, "endCursor": "cur_loop"}
					case "missing_page_info":
						delete(webhooksPayload, "pageInfo")
					case "null_page_info":
						webhooksPayload["pageInfo"] = nil
					case "missing_has_next_page":
						webhooksPayload["pageInfo"] = map[string]any{"endCursor": "cur_1"}
					case "null_has_next_page":
						webhooksPayload["pageInfo"] = map[string]any{"hasNextPage": nil, "endCursor": nil}
					case "non_bool_has_next_page":
						webhooksPayload["pageInfo"] = map[string]any{"hasNextPage": "false", "endCursor": ""}
					case "missing_webhooks":
						dataPayload = map[string]any{}
					case "null_nodes":
						webhooksPayload["nodes"] = nil
						webhooksPayload["pageInfo"] = map[string]any{"hasNextPage": false, "endCursor": nil}
					}
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"status": http.StatusOK,
						"data":   map[string]any{"data": dataPayload},
					})
				}))
				defer server.Close()

				client := newWebhookListTestClient(t, server, "linear")
				hooks, err := client.listLinearWebhooks(context.Background(), "ca_lin_1", 3)
				if !errors.Is(err, ErrWebhookListTruncated) {
					t.Fatalf("mode %s: err=%v hooks=%+v, want ErrWebhookListTruncated", mode, err, hooks)
				}
				if hooks != nil {
					t.Fatalf("mode %s: truncated Linear list must not return partial hooks: %+v", mode, hooks)
				}
			})
		}
	})

	t.Run("accepts explicit hasNextPage=false with null endCursor on empty last page", func(t *testing.T) {
		t.Parallel()
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": http.StatusOK,
				"data": map[string]any{
					"data": map[string]any{
						"webhooks": map[string]any{
							"nodes": []any{},
							"pageInfo": map[string]any{
								"hasNextPage": false,
								"endCursor":   nil,
							},
						},
					},
				},
			})
		}))
		defer server.Close()

		client := newWebhookListTestClient(t, server, "linear")
		hooks, err := client.ListLinearWebhooks(context.Background(), "ca_lin_1")
		if err != nil {
			t.Fatalf("ListLinearWebhooks empty last page with null endCursor: %v", err)
		}
		if len(hooks) != 0 {
			t.Fatalf("got %d hooks, want 0", len(hooks))
		}
	})
}
