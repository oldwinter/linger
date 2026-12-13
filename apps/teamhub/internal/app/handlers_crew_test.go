package app

import "net/http"

var crewReadOnlyAllowlistRoutes = []string{
	http.MethodGet + " /api/agent/v1/crew/overview",
	http.MethodPost + " /api/agent/v1/crew/dry-run",
	http.MethodPost + " /api/agent/v1/crew/resolve",
}
