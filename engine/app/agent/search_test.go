package agent

import (
	"context"
	"encoding/json"
	"testing"
)

func TestSearchOffersEveryTimeOfDay(t *testing.T) {
	a := NewActivities(Options{Sleep: noLatency})
	raw, err := a.SearchFlights(context.Background(), json.RawMessage(`{"args":"Mumbai to Chennai Monday evening"}`))
	if err != nil {
		t.Fatal(err)
	}
	var out struct{ Results []struct{ Depart string } }
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	var morning, afternoon, evening bool
	for _, r := range out.Results {
		morning = morning || r.Depart < "12:00"
		afternoon = afternoon || (r.Depart >= "12:00" && r.Depart < "17:00")
		evening = evening || r.Depart >= "17:00"
	}
	if !morning || !afternoon || !evening {
		t.Fatalf("morning=%v afternoon=%v evening=%v", morning, afternoon, evening)
	}
}

func TestBookingIsForTheFlightAsked(t *testing.T) {
	a := NewActivities(Options{Sleep: noLatency})
	raw, err := a.BookFlight(context.Background(), json.RawMessage(`{"args":"book flight 6E-789 Mumbai to Chennai"}`))
	if err != nil {
		t.Fatal(err)
	}
	var out struct{ Flight string }
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	if out.Flight != "6E-789" {
		t.Fatalf("flight = %q", out.Flight)
	}
}
