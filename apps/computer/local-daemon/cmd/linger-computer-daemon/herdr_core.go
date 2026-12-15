package main

import "context"

func (c *controlController) TerminalConversation(ctx context.Context, address string, createdMS uint64) any {
	return c.daemon.TerminalConversation(ctx, address, createdMS)
}
