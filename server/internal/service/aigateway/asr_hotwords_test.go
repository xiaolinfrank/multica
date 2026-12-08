package aigateway

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestMergeASRHotwords(t *testing.T) {
	maxASCII := strings.Repeat("a", 30)
	maxHan := strings.Repeat("词", 10) + strings.Repeat("a", 20)
	enterprise := " enterprise | 4, enterprise|8,priority|100, malformed, white space|5, pipes|word|1, zero|0, negative|-1, large|101"
	client := []ASRHotword{
		{Word: "enterprise", Weight: 11},
		{Word: "  client\t", Weight: 1},
		{Word: "client", Weight: 11},
		{Word: maxASCII, Weight: 11},
		{Word: maxHan, Weight: 3},
		{Word: "a" + maxASCII, Weight: 2},
		{Word: strings.Repeat("字", 11), Weight: 2},
		{Word: "white\u3000space", Weight: 2},
		{Word: "comma,word", Weight: 2},
		{Word: "pipe|word", Weight: 2},
		{Word: "zero", Weight: 0},
		{Word: "negative", Weight: -1},
		{Word: "large", Weight: 12},
		{Word: "clientPriority", Weight: 100},
		{Word: "", Weight: 3},
	}
	want := "enterprise|4,client|1," + maxASCII + "|11," + maxHan + "|3"
	if got := mergeASRHotwords(enterprise, client); got != want {
		t.Fatalf("hotwords = %q, want %q", got, want)
	}
}

func TestMergeASRHotwordsLimitAfterDeduplication(t *testing.T) {
	var client []ASRHotword
	for i := range 140 {
		client = append(client, ASRHotword{Word: fmt.Sprintf("word%d", i), Weight: 1})
	}
	words := strings.Split(mergeASRHotwords("server|3,word0|9", client), ",")
	if len(words) != 128 {
		t.Fatalf("got %d hotwords, want 128", len(words))
	}
	if words[0] != "server|3" || words[1] != "word0|9" || words[2] != "word1|1" || words[127] != "word126|1" {
		t.Fatalf("unexpected order or truncation: %v", words)
	}
}

func TestASRHotwordJSONIgnoresInvalidEntries(t *testing.T) {
	var client []ASRHotword
	err := json.Unmarshal([]byte(`[
		{"word":"first"}, null, 17, ["array"], "string", {}, {"word":false},
		{"word":"fractional","weight":5.5}, {"word":"stringWeight","weight":"5"},
		{"word":"nullWeight","weight":null}, {"word":"boolWeight","weight":true},
		{"word":"largeWeight","weight":1000000000000000000000000000},
		{"word":"zeroWeight","weight":0}, {"word":"last","weight":7}
	]`), &client)
	if err != nil {
		t.Fatal(err)
	}
	if got := mergeASRHotwords("", client); got != "first|10,last|7" {
		t.Fatalf("hotwords = %q, want first|10,last|7", got)
	}
}
