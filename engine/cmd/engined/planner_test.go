package main

import (
	"context"
	"testing"

	"github.com/dharaneswar339/durexec/app/agent"
)

func TestDemoPlannerRebooksInOtherWordsWhenBookingIsForgotten(t *testing.T) {
	const goal = "Book a flight from Bangalore to Delhi on Friday morning"
	plan := func(step int, tools ...string) agent.Plan {
		in := agent.PlanInput{Goal: goal, Step: step}
		for _, tool := range tools {
			in.Transcript = append(in.Transcript, agent.Turn{Call: agent.ToolCall{Tool: tool}})
		}
		p, err := demoPlanner{}.Plan(context.Background(), in)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}

	first := plan(1, agent.ActivitySearchFlights)
	again := plan(2, agent.ActivitySearchFlights)
	if first.Tool != agent.ActivityBookFlight || again.Tool != agent.ActivityBookFlight {
		t.Fatalf("tools = %q then %q, want two bookings", first.Tool, again.Tool)
	}
	if first.Args == again.Args {
		t.Errorf("second booking repeats the wording %q", again.Args)
	}
	if p := plan(2, agent.ActivitySearchFlights, agent.ActivityBookFlight); !p.Done {
		t.Errorf("remembered booking: got %+v, want done", p)
	}
	if p := plan(3, agent.ActivitySearchFlights, agent.ActivityBookFlight); !p.Done {
		t.Errorf("after rebooking: got %+v, want done", p)
	}
}
