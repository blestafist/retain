package lang

import "testing"

func TestGermanArticlePrompt(t *testing.T) {
	for _, tc := range []struct {
		term, article, pos string
		answer, prompt     string
	}{
		{"die Stimmung", "", "", "die", "Stimmung"},
		{"der Nachbar", "die", "noun", "der", "Nachbar"},
		{"Größe", "die", "", "die", "Größe"},
		{"das ist gut", "das", "", "", ""},
		{"der Lehrer; die Lehrerin", "der", "noun", "", ""},
		{"der Hund, die Hunde", "der", "noun", "", ""},
		{"der/die Reisende", "der", "noun", "", ""},
	} {
		t.Run(tc.term, func(t *testing.T) {
			answer, prompt := GermanArticlePrompt(tc.term, tc.article, tc.pos)
			if answer != tc.answer || prompt != tc.prompt {
				t.Errorf("GermanArticlePrompt() = %q, %q, want %q, %q", answer, prompt, tc.answer, tc.prompt)
			}
		})
	}
}
