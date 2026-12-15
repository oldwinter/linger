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
				headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=100&page=2>; type="application/json"; rel="next", <https://api.github.com/repos/acme/repo/hooks?per_page=100&page=2>; rel="last"`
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

	t.Run("accepts explicit empty JSON array page", func(t *testing.T) {
		t.Parallel()
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusOK, "data": []any{}})
		}))
		defer server.Close()

		client := newWebhookListTestClient(t, server, "github")
		hooks, err := client.ListGitHubRepoWebhooks(context.Background(), "ca_gh_1", "acme", "repo")
		if err != nil {
			t.Fatalf("ListGitHubRepoWebhooks empty array: %v", err)
		}
		if len(hooks) != 0 {
			t.Fatalf("got %d hooks, want 0", len(hooks))
		}
	})

	t.Run("fails closed with ErrWebhookListTruncated on page cap, invalid Link, null/non-array page, invalid ID, or cycle", func(t *testing.T) {
		t.Parallel()
		for _, mode := range []string{
			"cap_full_page",
			"cap_link_next",
			"bad_link_path",
			"cycle",
			"short_page_missing_angle_rel_next",
			"short_page_missing_angle_quoted_rel_next",
			"short_page_unclosed_angle_rel_next",
			"short_page_unclosed_angle_before_prev",
			"prev_then_malformed_next",
			"next_missing_pagination_param",
			"next_non_numeric_page",
			"short_page_missing_semicolon_type_then_rel_next",
			"short_page_missing_semicolon_unquoted_type_then_rel_next",
			"short_page_missing_semicolon_rel_next_then_type",
			"short_page_malformed_quote_in_non_rel_param",
			"short_page_trailing_semicolon_empty_param",
			"null_page_body",
			"object_page_body",
			"number_page_body",
			"null_item_entry",
			"missing_id_entry",
			"zero_id_entry",
			"negative_id_entry",
			"null_id_entry",
			"string_id_entry",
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
					var data any = []map[string]any{
						{"id": int64(page*10 + 1), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_a"}},
						{"id": int64(page*10 + 2), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_b"}},
					}
					shortItems := []map[string]any{
						{"id": int64(page*10 + 1), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_a"}},
					}
					switch mode {
					case "cap_link_next":
						headers["Link"] = fmt.Sprintf(`<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=%d>; rel="next"`, page+1)
						data = shortItems
					case "bad_link_path":
						headers["Link"] = `<https://evil.example/other/path?page=2>; rel="next"`
						data = shortItems
					case "cycle":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=1>; rel="next"`
						data = shortItems
					case "short_page_missing_angle_rel_next":
						headers["Link"] = `https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2; rel=next`
						data = shortItems
					case "short_page_missing_angle_quoted_rel_next":
						headers["Link"] = `https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2; rel="next"`
						data = shortItems
					case "short_page_unclosed_angle_rel_next":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2; rel="next"`
						data = shortItems
					case "short_page_unclosed_angle_before_prev":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2; rel="next", <https://api.github.com/repos/acme/repo/hooks?per_page=2&page=1>; rel="prev"`
						data = shortItems
					case "prev_then_malformed_next":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=1>; rel="prev", https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2; rel=next`
						data = shortItems
					case "next_missing_pagination_param":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?foo=bar>; rel="next"`
						data = shortItems
					case "next_non_numeric_page":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?page=abc>; rel="next"`
						data = shortItems
					case "short_page_missing_semicolon_type_then_rel_next":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2>; type="application/json" rel="next"`
						data = shortItems
					case "short_page_missing_semicolon_unquoted_type_then_rel_next":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2>; type=json rel=next`
						data = shortItems
					case "short_page_missing_semicolon_rel_next_then_type":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2>; rel="next" type="application/json"`
						data = shortItems
					case "short_page_malformed_quote_in_non_rel_param":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=2>; title="bad"junk; rel="prev"`
						data = shortItems
					case "short_page_trailing_semicolon_empty_param":
						headers["Link"] = `<https://api.github.com/repos/acme/repo/hooks?per_page=2&page=1>; rel="prev";`
						data = shortItems
					case "null_page_body":
						data = nil
					case "object_page_body":
						data = map[string]any{"hooks": []any{}}
					case "number_page_body":
						data = 123
					case "null_item_entry":
						data = []any{nil}
					case "missing_id_entry":
						data = []map[string]any{{"active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_a"}}}
					case "zero_id_entry":
						data = []map[string]any{{"id": 0, "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_a"}}}
					case "negative_id_entry":
						data = []map[string]any{{"id": -7, "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_a"}}}
					case "null_id_entry":
						data = []map[string]any{{"id": nil, "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_a"}}}
					case "string_id_entry":
						data = []map[string]any{{"id": "not-an-int", "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_a"}}}
					}
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusOK, "headers": headers, "data": data})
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

	t.Run("accepts valid RFC 8288 pagination Link headers for prev, last, first, and next", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name        string
			page1Link   string
			page2Link   string
			wantHookIDs []string
		}{
			{
				name:        "valid rel=prev full URL on page 2",
				page1Link:   `<https://api.github.com/repos/acme/repo/hooks?per_page=100&page=2>; rel="next"`,
				page2Link:   `<https://api.github.com/repos/acme/repo/hooks?per_page=100&page=1>; rel="prev"`,
				wantHookIDs: []string{"101", "202"},
			},
			{
				name:        "valid rel=last relative URL on page 1",
				page1Link:   `</repos/acme/repo/hooks?page=1>; rel="last"`,
				wantHookIDs: []string{"101"},
			},
			{
				name:        "valid rel=first and rel=prev on page 2",
				page1Link:   `<https://api.github.com/repos/acme/repo/hooks?per_page=100&page=2>; rel="next", <https://api.github.com/repos/acme/repo/hooks?per_page=100&page=2>; rel="last"`,
				page2Link:   `<https://api.github.com/repos/acme/repo/hooks?per_page=100&page=1>; rel="first", <https://api.github.com/repos/acme/repo/hooks?per_page=100&page=1>; rel="prev"`,
				wantHookIDs: []string{"101", "202"},
			},
			{
				name:        "valid page 2 last page with prev=1, first=1, and last=2 without next",
				page1Link:   `</repos/acme/repo/hooks?page=2>; rel="next", </repos/acme/repo/hooks?page=2>; rel="last"`,
				page2Link:   `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=1>; rel="first", </repos/acme/repo/hooks?page=2>; rel="last"`,
				wantHookIDs: []string{"101", "202"},
			},
			{
				name:        "valid page 2 last page with last=2 only without next",
				page1Link:   `</repos/acme/repo/hooks?page=2>; rel="next"`,
				page2Link:   `</repos/acme/repo/hooks?page=2>; rel="last"`,
				wantHookIDs: []string{"101", "202"},
			},
			{
				name:        "valid relative rel=next and rel=last then rel=prev",
				page1Link:   `</repos/acme/repo/hooks?page=2>; rel="next", </repos/acme/repo/hooks?page=2>; rel="last"`,
				page2Link:   `</repos/acme/repo/hooks?page=1>; rel="prev"`,
				wantHookIDs: []string{"101", "202"},
			},
			{
				name:        "valid unquoted rel=next with quoted delimiters in non-rel params",
				page1Link:   `</repos/acme/repo/hooks?page=2>; title="a;b,c\"d"; REL=NEXT`,
				page2Link:   `</repos/acme/repo/hooks?page=1>; rel=prev`,
				wantHookIDs: []string{"101", "202"},
			},
			{
				name:        "valid combined rel=next last then rel=prev first",
				page1Link:   `</repos/acme/repo/hooks?page=2>; rel="next last"`,
				page2Link:   `</repos/acme/repo/hooks?page=1>; rel="prev first"`,
				wantHookIDs: []string{"101", "202"},
			},
			{
				name:        "whitespace-only Link header treated as absent on short page",
				page1Link:   "   \t  ",
				wantHookIDs: []string{"101"},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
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
						headers["Link"] = tc.page1Link
						items = []map[string]any{{
							"id": 101, "active": true, "events": []string{"pull_request"},
							"config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_101"},
						}}
					} else {
						if tc.page2Link != "" {
							headers["Link"] = tc.page2Link
						}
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
					t.Fatalf("ListGitHubRepoWebhooks(%s): %v", tc.name, err)
				}
				if len(hooks) != len(tc.wantHookIDs) {
					t.Fatalf("got %d hooks (%+v), want %d", len(hooks), hooks, len(tc.wantHookIDs))
				}
				for i, wantID := range tc.wantHookIDs {
					if hooks[i].ID != wantID {
						t.Fatalf("hook[%d].ID = %q, want %q", i, hooks[i].ID, wantID)
					}
				}
			})
		}
	})

	t.Run("rejects all malformed RFC 8288 Link headers on both short and full pages", func(t *testing.T) {
		t.Parallel()
		malformedLinks := []struct {
			name string
			link string
		}{
			{name: "bare_trailing_semicolon", link: `</repos/acme/repo/hooks?page=2>;`},
			{name: "bare_trailing_semicolon_spaces", link: `</repos/acme/repo/hooks?page=2>;   `},
			{name: "missing_rel_no_params", link: `</repos/acme/repo/hooks?page=2>`},
			{name: "missing_rel_non_rel_param_only", link: `</repos/acme/repo/hooks?page=2>; type="application/json"`},
			{name: "second_item_missing_rel", link: `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=2>`},
			{name: "second_item_bare_semicolon", link: `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=2>;`},
			{name: "double_semicolon_before_rel", link: `</repos/acme/repo/hooks?page=2>;; rel="next"`},
			{name: "double_semicolon_after_rel", link: `</repos/acme/repo/hooks?page=2>; rel="next";;`},
			{name: "blank_param_between_semicolons", link: `</repos/acme/repo/hooks?page=2>; type="application/json"; ; rel="next"`},
			{name: "trailing_semicolon_after_rel", link: `</repos/acme/repo/hooks?page=2>; rel="prev";`},
			{name: "leading_comma", link: `, </repos/acme/repo/hooks?page=1>; rel="prev"`},
			{name: "trailing_comma", link: `</repos/acme/repo/hooks?page=1>; rel="prev",`},
			{name: "trailing_comma_spaces", link: `</repos/acme/repo/hooks?page=1>; rel="prev",   `},
			{name: "consecutive_commas", link: `</repos/acme/repo/hooks?page=1>; rel="prev",, </repos/acme/repo/hooks?page=2>; rel="last"`},
			{name: "comma_only", link: `,`},
			{name: "empty_angle_brackets", link: `<>; rel="prev"`},
			{name: "unclosed_angle_bracket", link: `</repos/acme/repo/hooks?page=2; rel="next"`},
			{name: "stray_text_before_angle", link: `junk</repos/acme/repo/hooks?page=2>; rel="next"`},
			{name: "stray_text_after_angle", link: `</repos/acme/repo/hooks?page=2>junk; rel="next"`},
			{name: "invalid_url_target", link: `<not-a-url>; rel="prev"`},
			{name: "invalid_scheme_target", link: `<javascript:alert(1)>; rel="prev"`},
			{name: "empty_host_target", link: `<https://>; rel="prev"`},
			{name: "empty_rel_quoted", link: `</repos/acme/repo/hooks?page=2>; rel=""`},
			{name: "blank_rel_quoted", link: `</repos/acme/repo/hooks?page=2>; rel="   "`},
			{name: "empty_rel_unquoted", link: `</repos/acme/repo/hooks?page=2>; rel=`},
			{name: "valueless_rel_param", link: `</repos/acme/repo/hooks?page=2>; rel`},
			{name: "unknown_rel_token", link: `</repos/acme/repo/hooks?page=2>; rel="nxt"`},
			{name: "contradictory_rel_tokens", link: `</repos/acme/repo/hooks?page=2>; rel="prev next"`},
			{name: "contradictory_first_last_tokens", link: `</repos/acme/repo/hooks?page=2>; rel="first last"`},
			{name: "duplicate_rel_param_same_item", link: `</repos/acme/repo/hooks?page=2>; rel="prev"; rel="next"`},
			{name: "duplicate_rel_token_same_item", link: `</repos/acme/repo/hooks?page=2>; rel="next next"`},
			{name: "duplicate_rel_next_same_page", link: `</repos/acme/repo/hooks?page=2>; rel="next", </repos/acme/repo/hooks?page=2>; rel="next"`},
			{name: "duplicate_rel_next_different_pages", link: `</repos/acme/repo/hooks?page=2>; rel="next", </repos/acme/repo/hooks?page=3>; rel="next"`},
			{name: "duplicate_rel_prev", link: `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=1>; rel="prev"`},
			{name: "missing_semicolon_between_params", link: `</repos/acme/repo/hooks?page=2>; type="application/json" rel="next"`},
			{name: "unclosed_quote_rel", link: `</repos/acme/repo/hooks?page=2>; rel="next`},
			{name: "unclosed_quote_other_param", link: `</repos/acme/repo/hooks?page=2>; title="unclosed; rel="prev"`},
			{name: "truncated_escape_in_quote", link: `</repos/acme/repo/hooks?page=2>; title="abc\"`},
			{name: "dangling_backslash_in_quote", link: `</repos/acme/repo/hooks?page=2>; title="abc\`},
			{name: "control_char_only_header", link: "\r\n"},
			{name: "pipe_in_prev_page_value", link: `</repos/acme/repo/hooks?page=1|>; rel="prev"`},
			{name: "pipe_in_last_page_value", link: `</repos/acme/repo/hooks?page=1|>; rel="last"`},
			{name: "pipe_in_other_query_param", link: `</repos/acme/repo/hooks?page=1&extra=a|b>; rel="last"`},
			{name: "space_in_target_url", link: `</repos/acme/repo/hooks?page=1 >; rel="last"`},
			{name: "backtick_in_target_url", link: "</repos/acme/repo/hooks?page=1`>; rel=\"last\""},
			{name: "braces_in_target_url", link: `</repos/acme/repo/hooks?page=1{}>; rel="last"`},
			{name: "backslash_in_target_url", link: `</repos/acme/repo/hooks?page=1\>; rel="last"`},
			{name: "caret_in_target_url", link: `</repos/acme/repo/hooks?page=1^>; rel="last"`},
			{name: "invalid_percent_escape_short", link: `</repos/acme/repo/hooks?page=1%2>; rel="last"`},
			{name: "invalid_percent_escape_nonhex", link: `</repos/acme/repo/hooks?page=1%ZZ>; rel="last"`},
			{name: "fragment_in_target_url", link: `</repos/acme/repo/hooks?page=1#frag>; rel="last"`},
			{name: "brackets_in_query", link: `</repos/acme/repo/hooks?page=1&a[0]=b>; rel="last"`},
			{name: "triple_slash_path", link: `<///repos/acme/repo/hooks?page=1>; rel="last"`},
			{name: "wrong_path_on_last", link: `</repos/other/repo/hooks?page=1>; rel="last"`},
			{name: "missing_query_on_last", link: `</repos/acme/repo/hooks>; rel="last"`},
			{name: "missing_page_param_on_last", link: `</repos/acme/repo/hooks?per_page=100>; rel="last"`},
			{name: "cursor_without_page_on_next", link: `</repos/acme/repo/hooks?after=cur_1>; rel="next"`},
			{name: "encoded_pipe_in_page", link: `</repos/acme/repo/hooks?page=1%7C>; rel="last"`},
			{name: "non_numeric_page_on_last", link: `</repos/acme/repo/hooks?page=abc>; rel="last"`},
			{name: "zero_page_on_last", link: `</repos/acme/repo/hooks?page=0>; rel="last"`},
			{name: "negative_page_on_last", link: `</repos/acme/repo/hooks?page=-1>; rel="last"`},
			{name: "plus_signed_page_on_last", link: `</repos/acme/repo/hooks?page=%2B1>; rel="last"`},
			{name: "space_prefixed_page_on_last", link: `</repos/acme/repo/hooks?page=+1>; rel="last"`},
			{name: "leading_zero_page_on_last", link: `</repos/acme/repo/hooks?page=01>; rel="last"`},
			{name: "duplicate_conflicting_page_param", link: `</repos/acme/repo/hooks?page=1&page=2>; rel="last"`},
			{name: "duplicate_identical_page_param", link: `</repos/acme/repo/hooks?page=1&page=1>; rel="last"`},
			{name: "case_variant_duplicate_page_param", link: `</repos/acme/repo/hooks?page=1&Page=2>; rel="last"`},
			{name: "invalid_per_page_param", link: `</repos/acme/repo/hooks?per_page=abc&page=1>; rel="last"`},
			{name: "future_last_without_next", link: `</repos/acme/repo/hooks?page=2>; rel="last"`},
			{name: "next_exceeds_last", link: `</repos/acme/repo/hooks?page=3>; rel="next", </repos/acme/repo/hooks?page=2>; rel="last"`},
			{name: "next_not_after_current_page", link: `</repos/acme/repo/hooks?page=1>; rel="next", </repos/acme/repo/hooks?page=2>; rel="last"`},
			{name: "prev_on_page_1", link: `</repos/acme/repo/hooks?page=1>; rel="prev"`},
			{name: "first_only_on_page_1", link: `</repos/acme/repo/hooks?page=1>; rel="first"`},
			{name: "first_not_page_1_with_next", link: `</repos/acme/repo/hooks?page=2>; rel="first", </repos/acme/repo/hooks?page=3>; rel="next"`},
			{name: "cross_element_first_and_last_same_page", link: `</repos/acme/repo/hooks?page=1>; rel="first", </repos/acme/repo/hooks?page=1>; rel="last"`},
			{name: "cross_element_first_and_next_same_page", link: `</repos/acme/repo/hooks?page=1>; rel="first", </repos/acme/repo/hooks?page=1>; rel="next"`},
			{name: "cross_element_prev_and_next_same_page", link: `</repos/acme/repo/hooks?page=2>; rel="prev", </repos/acme/repo/hooks?page=2>; rel="next"`},
			{name: "duplicate_rel_last_different_pages", link: `</repos/acme/repo/hooks?page=2>; rel="next", </repos/acme/repo/hooks?page=2>; rel="last", </repos/acme/repo/hooks?page=3>; rel="last"`},
			{name: "duplicate_rel_first", link: `</repos/acme/repo/hooks?page=1>; rel="first", </repos/acme/repo/hooks?page=1>; rel="first", </repos/acme/repo/hooks?page=2>; rel="next"`},
			{name: "combined_then_duplicate_last", link: `</repos/acme/repo/hooks?page=2>; rel="next last", </repos/acme/repo/hooks?page=2>; rel="last"`},
			{name: "skip_page_2_next_3_last_3", link: `</repos/acme/repo/hooks?per_page=2&page=3>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`},
			{name: "skip_page_2_next_3_only", link: `</repos/acme/repo/hooks?per_page=2&page=3>; rel="next"`},
			{name: "consecutive_next_exceeds_last", link: `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=1>; rel="last"`},
			{name: "mismatched_per_page_param", link: `</repos/acme/repo/hooks?per_page=100&page=2>; rel="next", </repos/acme/repo/hooks?per_page=100&page=2>; rel="last"`},
			{name: "duplicate_per_page_param", link: `</repos/acme/repo/hooks?per_page=2&per_page=2&page=1>; rel="last"`},
			{name: "case_variant_per_page_param", link: `</repos/acme/repo/hooks?Per_Page=2&page=1>; rel="last"`},
			{name: "conflicting_cursor_pagination_param", link: `</repos/acme/repo/hooks?per_page=2&page=2&after=cur_1>; rel="next"`},
			{name: "unknown_query_param_with_page", link: `</repos/acme/repo/hooks?per_page=2&page=1&offset=10>; rel="last"`},
			{name: "trailing_ampersand_in_query", link: `</repos/acme/repo/hooks?per_page=2&page=1&>; rel="last"`},
			{name: "double_ampersand_in_query", link: `</repos/acme/repo/hooks?per_page=2&&page=1>; rel="last"`},
			{name: "valueless_query_param", link: `</repos/acme/repo/hooks?page=1&per_page>; rel="last"`},
			{name: "percent_encoded_page_key", link: `</repos/acme/repo/hooks?%70age=1>; rel="last"`},
			{name: "percent_encoded_page_value", link: `</repos/acme/repo/hooks?page=%31>; rel="last"`},
		}
		for _, pageShape := range []struct {
			name  string
			items []map[string]any
		}{
			{
				name: "short_page",
				items: []map[string]any{
					{"id": int64(11), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_a"}},
				},
			},
			{
				name: "full_page",
				items: []map[string]any{
					{"id": int64(11), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_a"}},
					{"id": int64(12), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_b"}},
				},
			},
		} {
			for _, tc := range malformedLinks {
				t.Run(pageShape.name+"/"+tc.name, func(t *testing.T) {
					t.Parallel()
					server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
						w.Header().Set("Content-Type", "application/json")
						_ = json.NewEncoder(w).Encode(map[string]any{
							"status":  http.StatusOK,
							"headers": map[string]string{"Link": tc.link},
							"data":    pageShape.items,
						})
					}))
					defer server.Close()

					client := newWebhookListTestClient(t, server, "github")
					hooks, err := client.listGitHubRepoWebhooks(context.Background(), "ca_gh_1", "acme", "repo", 2, 3)
					if !errors.Is(err, ErrWebhookListTruncated) {
						t.Fatalf("%s/%s (%q): err=%v hooks=%+v, want ErrWebhookListTruncated", pageShape.name, tc.name, tc.link, err, hooks)
					}
					if hooks != nil {
						t.Fatalf("%s/%s (%q): must not return partial hooks: %+v", pageShape.name, tc.name, tc.link, hooks)
					}
				})
			}
		}
	})

	t.Run("validates page-2 Link URI chars, page params, and cross-element consistency on short and full pages", func(t *testing.T) {
		t.Parallel()
		page2Cases := []struct {
			name   string
			link   string
			wantOK bool
		}{
			{
				name:   "valid_prev_1_and_first_1",
				link:   `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=1>; rel="first"`,
				wantOK: true,
			},
			{
				name:   "valid_last_2_without_next",
				link:   `</repos/acme/repo/hooks?page=2>; rel="last"`,
				wantOK: true,
			},
			{
				name:   "valid_prev_1_first_1_and_last_2_without_next",
				link:   `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=1>; rel="first", </repos/acme/repo/hooks?page=2>; rel="last"`,
				wantOK: true,
			},
			{
				name:   "reject_raw_pipe_in_prev",
				link:   `</repos/acme/repo/hooks?page=1|>; rel="prev"`,
				wantOK: false,
			},
			{
				name:   "reject_encoded_pipe_in_prev",
				link:   `</repos/acme/repo/hooks?page=1%7C>; rel="prev"`,
				wantOK: false,
			},
			{
				name:   "reject_wrong_path_in_prev",
				link:   `</repos/other/repo/hooks?page=1>; rel="prev"`,
				wantOK: false,
			},
			{
				name:   "reject_missing_page_in_prev",
				link:   `</repos/acme/repo/hooks?per_page=2>; rel="prev"`,
				wantOK: false,
			},
			{
				name:   "reject_future_last_without_next",
				link:   `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=3>; rel="last"`,
				wantOK: false,
			},
			{
				name:   "reject_past_last_matching_prev",
				link:   `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=1>; rel="last"`,
				wantOK: false,
			},
			{
				name:   "reject_prev_equal_current_page",
				link:   `</repos/acme/repo/hooks?page=2>; rel="prev"`,
				wantOK: false,
			},
			{
				name:   "reject_prev_greater_than_current_page",
				link:   `</repos/acme/repo/hooks?page=3>; rel="prev"`,
				wantOK: false,
			},
			{
				name:   "reject_first_not_page_1",
				link:   `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=2>; rel="first"`,
				wantOK: false,
			},
			{
				name:   "reject_cross_element_prev_and_next_same_page",
				link:   `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=1>; rel="next"`,
				wantOK: false,
			},
			{
				name:   "reject_cross_element_first_and_next_same_page",
				link:   `</repos/acme/repo/hooks?page=1>; rel="first", </repos/acme/repo/hooks?page=1>; rel="next"`,
				wantOK: false,
			},
			{
				name:   "reject_next_equal_current_page",
				link:   `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=2>; rel="next"`,
				wantOK: false,
			},
			{
				name:   "reject_next_exceeds_last",
				link:   `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=4>; rel="next", </repos/acme/repo/hooks?page=3>; rel="last"`,
				wantOK: false,
			},
			{
				name:   "reject_duplicate_prev",
				link:   `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=1>; rel="prev"`,
				wantOK: false,
			},
			{
				name:   "reject_combined_prev_first_then_duplicate_first",
				link:   `</repos/acme/repo/hooks?page=1>; rel="prev first", </repos/acme/repo/hooks?page=1>; rel="first"`,
				wantOK: false,
			},
		}
		for _, pageShape := range []struct {
			name      string
			page2Data []map[string]any
			wantCount int
		}{
			{
				name: "short_page",
				page2Data: []map[string]any{
					{"id": int64(21), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_21"}},
				},
				wantCount: 3,
			},
			{
				name: "full_page",
				page2Data: []map[string]any{
					{"id": int64(21), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_21"}},
					{"id": int64(22), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_22"}},
				},
				wantCount: 4,
			},
		} {
			for _, tc := range page2Cases {
				t.Run(pageShape.name+"/"+tc.name, func(t *testing.T) {
					t.Parallel()
					server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						var req struct {
							Endpoint string `json:"endpoint"`
						}
						_ = json.NewDecoder(r.Body).Decode(&req)
						parsed, _ := url.Parse(req.Endpoint)
						page, _ := strconv.Atoi(parsed.Query().Get("page"))
						w.Header().Set("Content-Type", "application/json")
						if page == 1 {
							_ = json.NewEncoder(w).Encode(map[string]any{
								"status":  http.StatusOK,
								"headers": map[string]string{"Link": `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=2>; rel="last"`},
								"data": []map[string]any{
									{"id": int64(11), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_11"}},
									{"id": int64(12), "active": true, "config": map[string]any{"url": "https://hub.example.test/hooks/v1/wh_12"}},
								},
							})
							return
						}
						_ = json.NewEncoder(w).Encode(map[string]any{
							"status":  http.StatusOK,
							"headers": map[string]string{"Link": tc.link},
							"data":    pageShape.page2Data,
						})
					}))
					defer server.Close()

					client := newWebhookListTestClient(t, server, "github")
					hooks, err := client.listGitHubRepoWebhooks(context.Background(), "ca_gh_1", "acme", "repo", 2, 4)
					if tc.wantOK {
						if err != nil {
							t.Fatalf("%s/%s (%q): unexpected err=%v", pageShape.name, tc.name, tc.link, err)
						}
						if len(hooks) != pageShape.wantCount {
							t.Fatalf("%s/%s (%q): got %d hooks, want %d", pageShape.name, tc.name, tc.link, len(hooks), pageShape.wantCount)
						}
						return
					}
					if !errors.Is(err, ErrWebhookListTruncated) {
						t.Fatalf("%s/%s (%q): err=%v hooks=%+v, want ErrWebhookListTruncated", pageShape.name, tc.name, tc.link, err, hooks)
					}
					if hooks != nil {
						t.Fatalf("%s/%s (%q): must not return partial hooks: %+v", pageShape.name, tc.name, tc.link, hooks)
					}
				})
			}
		}
	})

	t.Run("enforces consecutive page sequence and cross-page advertised last page invariants", func(t *testing.T) {
		t.Parallel()
		type pageResp struct {
			link  string
			items []map[string]any
		}
		makeItem := func(id int64) map[string]any {
			return map[string]any{
				"id":     id,
				"active": true,
				"events": []string{"pull_request"},
				"config": map[string]any{"url": fmt.Sprintf("https://hub.example.test/hooks/v1/wh_%d", id)},
			}
		}
		for _, tc := range []struct {
			name        string
			pages       map[int]pageResp
			wantOK      bool
			wantHookIDs []string
			maxReqPage  int
		}{
			{
				name: "reject_page_1_skips_page_2_with_next_3_last_3",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=3>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(101)},
					},
					3: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="prev", </repos/acme/repo/hooks?per_page=2&page=1>; rel="first"`,
						items: []map[string]any{makeItem(301)},
					},
				},
				wantOK:     false,
				maxReqPage: 1,
			},
			{
				name: "reject_page_2_ends_early_with_prev_only_skipping_page_3_short",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(101)},
					},
					2: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=1>; rel="prev"`,
						items: []map[string]any{makeItem(201)},
					},
				},
				wantOK:     false,
				maxReqPage: 2,
			},
			{
				name: "reject_page_2_ends_early_with_prev_only_skipping_page_3_full",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(101), makeItem(102)},
					},
					2: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=1>; rel="prev"`,
						items: []map[string]any{makeItem(201), makeItem(202)},
					},
				},
				wantOK:     false,
				maxReqPage: 2,
			},
			{
				name: "reject_page_2_last_shrinks_from_3_to_2_without_next",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(101)},
					},
					2: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=1>; rel="prev", </repos/acme/repo/hooks?per_page=2&page=2>; rel="last"`,
						items: []map[string]any{makeItem(201)},
					},
				},
				wantOK:     false,
				maxReqPage: 2,
			},
			{
				name: "reject_page_2_last_shrinks_from_4_to_3_even_with_next",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=4>; rel="last"`,
						items: []map[string]any{makeItem(101)},
					},
					2: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=1>; rel="prev", </repos/acme/repo/hooks?per_page=2&page=3>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(201)},
					},
				},
				wantOK:     false,
				maxReqPage: 2,
			},
			{
				name: "reject_page_2_omits_link_on_short_page_before_advertised_last_3",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(101)},
					},
					2: {
						items: []map[string]any{makeItem(201)},
					},
				},
				wantOK:     false,
				maxReqPage: 2,
			},
			{
				name: "reject_full_page_continuation_empty_page_before_advertised_last_4",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=4>; rel="last"`,
						items: []map[string]any{makeItem(101), makeItem(102)},
					},
					2: {
						items: []map[string]any{makeItem(201), makeItem(202)},
					},
					3: {
						items: []map[string]any{},
					},
				},
				wantOK:     false,
				maxReqPage: 3,
			},
			{
				name: "reject_page_3_non_consecutive_prev_1",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(101)},
					},
					2: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=1>; rel="prev", </repos/acme/repo/hooks?per_page=2&page=3>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(201)},
					},
					3: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=1>; rel="prev", </repos/acme/repo/hooks?per_page=2&page=1>; rel="first"`,
						items: []map[string]any{makeItem(301)},
					},
				},
				wantOK:     false,
				maxReqPage: 3,
			},
			{
				name: "reject_page_3_combined_prev_first",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(101)},
					},
					2: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=1>; rel="prev", </repos/acme/repo/hooks?per_page=2&page=3>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(201)},
					},
					3: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=1>; rel="prev first"`,
						items: []map[string]any{makeItem(301)},
					},
				},
				wantOK:     false,
				maxReqPage: 3,
			},
			{
				name: "reject_page_2_mismatched_per_page_in_prev",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=2>; rel="last"`,
						items: []map[string]any{makeItem(101)},
					},
					2: {
						link:  `</repos/acme/repo/hooks?per_page=100&page=1>; rel="prev"`,
						items: []map[string]any{makeItem(201)},
					},
				},
				wantOK:     false,
				maxReqPage: 2,
			},
			{
				name: "reject_page_3_ends_early_after_page_2_grew_last_to_4",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(101)},
					},
					2: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=1>; rel="prev", </repos/acme/repo/hooks?per_page=2&page=3>; rel="next", </repos/acme/repo/hooks?per_page=2&page=4>; rel="last"`,
						items: []map[string]any{makeItem(201)},
					},
					3: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="prev", </repos/acme/repo/hooks?per_page=2&page=1>; rel="first"`,
						items: []map[string]any{makeItem(301)},
					},
				},
				wantOK:     false,
				maxReqPage: 3,
			},
			{
				name: "valid_3_pages_ending_with_prev_and_first",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(101), makeItem(102)},
					},
					2: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=1>; rel="prev", </repos/acme/repo/hooks?per_page=2&page=3>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(201), makeItem(202)},
					},
					3: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="prev", </repos/acme/repo/hooks?per_page=2&page=1>; rel="first"`,
						items: []map[string]any{makeItem(301)},
					},
				},
				wantOK:      true,
				wantHookIDs: []string{"101", "102", "201", "202", "301"},
				maxReqPage:  3,
			},
			{
				name: "valid_3_pages_ending_with_prev_first_and_last_3",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?page=2>; rel="next", </repos/acme/repo/hooks?page=3>; rel="last"`,
						items: []map[string]any{makeItem(101)},
					},
					2: {
						link:  `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=3>; rel="next", </repos/acme/repo/hooks?page=3>; rel="last"`,
						items: []map[string]any{makeItem(201)},
					},
					3: {
						link:  `</repos/acme/repo/hooks?page=2>; rel="prev", </repos/acme/repo/hooks?page=1>; rel="first", </repos/acme/repo/hooks?page=3>; rel="last"`,
						items: []map[string]any{makeItem(301)},
					},
				},
				wantOK:      true,
				wantHookIDs: []string{"101", "201", "301"},
				maxReqPage:  3,
			},
			{
				name: "valid_3_pages_with_last_growing_from_2_to_3",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=2>; rel="last"`,
						items: []map[string]any{makeItem(101)},
					},
					2: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=1>; rel="prev", </repos/acme/repo/hooks?per_page=2&page=3>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(201)},
					},
					3: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="prev", </repos/acme/repo/hooks?per_page=2&page=1>; rel="first"`,
						items: []map[string]any{makeItem(301)},
					},
				},
				wantOK:      true,
				wantHookIDs: []string{"101", "201", "301"},
				maxReqPage:  3,
			},
			{
				name: "valid_full_page_continuation_reaches_advertised_last_3",
				pages: map[int]pageResp{
					1: {
						link:  `</repos/acme/repo/hooks?per_page=2&page=2>; rel="next", </repos/acme/repo/hooks?per_page=2&page=3>; rel="last"`,
						items: []map[string]any{makeItem(101), makeItem(102)},
					},
					2: {
						items: []map[string]any{makeItem(201), makeItem(202)},
					},
					3: {
						items: []map[string]any{},
					},
				},
				wantOK:      true,
				wantHookIDs: []string{"101", "102", "201", "202"},
				maxReqPage:  3,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				maxSeenPage := 0
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					var req struct {
						Endpoint string `json:"endpoint"`
					}
					_ = json.NewDecoder(r.Body).Decode(&req)
					parsed, _ := url.Parse(req.Endpoint)
					if gotPerPage := parsed.Query().Get("per_page"); gotPerPage != "2" {
						t.Errorf("%s: request %q lost per_page=2 (got %q)", tc.name, req.Endpoint, gotPerPage)
					}
					page, _ := strconv.Atoi(parsed.Query().Get("page"))
					if page > maxSeenPage {
						maxSeenPage = page
					}
					resp, ok := tc.pages[page]
					if !ok {
						t.Errorf("%s: unexpected request for page %d", tc.name, page)
						w.WriteHeader(http.StatusInternalServerError)
						return
					}
					headers := map[string]string{}
					if resp.link != "" {
						headers["Link"] = resp.link
					}
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"status":  http.StatusOK,
						"headers": headers,
						"data":    resp.items,
					})
				}))
				defer server.Close()

				client := newWebhookListTestClient(t, server, "github")
				hooks, err := client.listGitHubRepoWebhooks(context.Background(), "ca_gh_1", "acme", "repo", 2, 5)
				if tc.maxReqPage > 0 && maxSeenPage != tc.maxReqPage {
					t.Fatalf("%s: max requested page = %d, want %d", tc.name, maxSeenPage, tc.maxReqPage)
				}
				if tc.wantOK {
					if err != nil {
						t.Fatalf("%s: unexpected err=%v", tc.name, err)
					}
					if len(hooks) != len(tc.wantHookIDs) {
						t.Fatalf("%s: got %d hooks (%+v), want %d", tc.name, len(hooks), hooks, len(tc.wantHookIDs))
					}
					for i, wantID := range tc.wantHookIDs {
						if hooks[i].ID != wantID {
							t.Fatalf("%s: hook[%d].ID = %q, want %q", tc.name, i, hooks[i].ID, wantID)
						}
					}
					return
				}
				if !errors.Is(err, ErrWebhookListTruncated) {
					t.Fatalf("%s: err=%v hooks=%+v, want ErrWebhookListTruncated", tc.name, err, hooks)
				}
				if hooks != nil {
					t.Fatalf("%s: truncated list must not return partial hooks: %+v", tc.name, hooks)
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

	t.Run("fails closed with ErrWebhookListTruncated on missing or malformed pageInfo, missing endCursor, invalid node ID, cursor cycle, or page cap", func(t *testing.T) {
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
			"null_data",
			"missing_webhooks",
			"null_nodes",
			"non_array_nodes",
			"null_node_element",
			"missing_id_node",
			"null_id_node",
			"empty_id_node",
			"blank_id_node",
			"non_string_id_node",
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
					var dataPayload any = map[string]any{"webhooks": webhooksPayload}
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
					case "null_data":
						dataPayload = nil
					case "missing_webhooks":
						dataPayload = map[string]any{}
					case "null_nodes":
						webhooksPayload["nodes"] = nil
						webhooksPayload["pageInfo"] = map[string]any{"hasNextPage": false, "endCursor": nil}
					case "non_array_nodes":
						webhooksPayload["nodes"] = map[string]any{"id": "lin_wh_1"}
						webhooksPayload["pageInfo"] = map[string]any{"hasNextPage": false, "endCursor": nil}
					case "null_node_element":
						webhooksPayload["nodes"] = []any{nil}
						webhooksPayload["pageInfo"] = map[string]any{"hasNextPage": false, "endCursor": nil}
					case "missing_id_node":
						webhooksPayload["nodes"] = []any{map[string]any{"label": "Managed Linear", "url": "https://hub.example.test/hooks/v1/wh_other", "enabled": true}}
						webhooksPayload["pageInfo"] = map[string]any{"hasNextPage": false, "endCursor": nil}
					case "null_id_node":
						webhooksPayload["nodes"] = []any{map[string]any{"id": nil, "url": "https://hub.example.test/hooks/v1/wh_other"}}
						webhooksPayload["pageInfo"] = map[string]any{"hasNextPage": false, "endCursor": nil}
					case "empty_id_node":
						webhooksPayload["nodes"] = []any{map[string]any{"id": "", "url": "https://hub.example.test/hooks/v1/wh_other"}}
						webhooksPayload["pageInfo"] = map[string]any{"hasNextPage": false, "endCursor": nil}
					case "blank_id_node":
						webhooksPayload["nodes"] = []any{map[string]any{"id": "   \t ", "url": "https://hub.example.test/hooks/v1/wh_other"}}
						webhooksPayload["pageInfo"] = map[string]any{"hasNextPage": false, "endCursor": nil}
					case "non_string_id_node":
						webhooksPayload["nodes"] = []any{map[string]any{"id": 12345, "url": "https://hub.example.test/hooks/v1/wh_other"}}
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
