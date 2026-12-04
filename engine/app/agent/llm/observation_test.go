package llm

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/dharaneswar339/durexec/app/agent"
)

func TestPlannerSeesTheWholeSearchResult(t *testing.T) {
	a := agent.NewActivities(agent.Options{Sleep: func(context.Context, time.Duration) error { return nil }})
	raw, err := a.SearchFlights(context.Background(), []byte(`{"args":"I need one seat from Hyderabad to Kolkata on Saturday afternoon for two people"}`))
	if err != nil {
		t.Fatal(err)
	}
	prompt := (&GroqPlanner{}).userPrompt(agent.PlanInput{Goal: "g", Transcript: []agent.Turn{{Observation: raw}}})
	if !strings.Contains(prompt, string(raw)) {
		t.Fatalf("observation cut off:\n%s", prompt)
	}
}
