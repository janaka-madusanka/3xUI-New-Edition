package packagerouting

import "testing"

func TestValidate(t *testing.T) {
	good := Request{Owner: 1, Routes: []Route{{InboundID: 2, PublicPort: 443, InternalPort: 10443, Transport: "tcp", Names: []string{"zoom.us"}}}}
	if err := Validate(good); err != nil {
		t.Fatal(err)
	}
	tests := []Route{
		{InboundID: 2, PublicPort: 22, InternalPort: 10443, Transport: "tcp", Names: []string{"zoom.us"}},
		{InboundID: 2, PublicPort: 443, InternalPort: 10443, Transport: "tcp", Names: []string{"zoom.us; include /tmp/evil"}},
		{InboundID: 2, PublicPort: 443, InternalPort: 10443, Transport: "udp", Names: []string{"zoom.us"}},
		{InboundID: 2, PublicPort: 443, InternalPort: 443, Transport: "tcp", Names: []string{"zoom.us"}},
	}
	for _, r := range tests {
		if Validate(Request{Owner: 1, Routes: []Route{r}}) == nil {
			t.Fatalf("accepted invalid route: %+v", r)
		}
	}
	good.Routes = append(good.Routes, good.Routes[0])
	if Validate(good) == nil {
		t.Fatal("accepted duplicate")
	}
}
