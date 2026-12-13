package scheduler

import "testing"

func TestGatewayUsageJobSpec(t *testing.T) {
	job := GatewayUsageJob(nil, "")
	if err := job.validate(); err != nil {
		t.Fatal(err)
	}
}
