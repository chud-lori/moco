package reader

import (
	"strings"
	"testing"
)

func TestParseMarkdownDropsJavaScriptLinks(t *testing.T) {
	cases := []string{
		"[x](javascript:alert(1))",
		"[x](JavaScript:alert(1))",
		"[x](<javascript:alert(1)>)",
		"[x](java&#x73;cript:alert(1))",
		"![x](javascript:alert(1))",
		"<javascript:alert(1)>",
		"[x][r]\n\n[r]: javascript:alert(1)",
	}
	for _, src := range cases {
		html := strings.ToLower(string(ParseMarkdown("t", []byte(src)).HTML))
		if strings.Contains(html, `href="javascript:`) || strings.Contains(html, `src="javascript:`) {
			t.Errorf("%q rendered a javascript: url: %s", src, html)
		}
	}
}
