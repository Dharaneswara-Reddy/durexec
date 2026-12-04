package agent

import (
	"encoding/json"
	"testing"
)

func planInputs(t *testing.T, c *fakeCtx) []PlanInput {
	t.Helper()
	var out []PlanInput
	for i, name := range c.calls {
		if name != ActivityPlan {
			continue
		}
		var in PlanInput
		if err := json.Unmarshal(c.inputs[i], &in); err != nil {
			t.Fatal(err)
		}
		out = append(out, in)
	}
	return out
}

func tools(turns []Turn) []string {
	out := []string{}
	for _, turn := range turns {
		out = append(out, turn.Call.Tool)
	}
	return out
}

// Search, book, book again and done must fit the default budget, and only the
// first booking is hidden from later planning.
func TestForgetAfterBookingHidesOnlyTheFirstBooking(t *testing.T) {
	ctx := newFakeCtx(
		Plan{Tool: ActivitySearchFlights, Args: "search"},
		Plan{Tool: ActivityBookFlight, Args: "first wording"},
		Plan{Tool: ActivityBookFlight, Args: "second wording"},
		Plan{Done: true, Answer: "booked"},
	)
	ctx.approve("ops-1")

	res, err := Run(ctx, Request{Goal: "g", ForgetAfterBooking: true})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if res.BudgetExceeded {
		t.Fatal("budget exceeded")
	}

	in := planInputs(t, ctx)
	if len(in) != 4 {
		t.Fatalf("plan calls = %d, want 4", len(in))
	}
	if got := tools(in[2].Transcript); len(got) != 1 || got[0] != ActivitySearchFlights {
		t.Errorf("third plan saw %v, want only the search", got)
	}
	if got := in[3].Transcript; len(got) != 2 || got[1].Call.Args != "second wording" {
		t.Errorf("fourth plan saw %+v, want search and the second booking", got)
	}
	if len(res.Transcript) != 3 || res.Transcript[1].Call.Args != "first wording" {
		t.Errorf("result transcript = %+v, want all three turns", res.Transcript)
	}
}
