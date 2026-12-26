package main

import "context"

func (c *controlController) TerminalConversation(ctx context.Context, address string, createdMS uint64) any {
	return c.daemon.TerminalConversation(ctx, address, createdMS)
}

func (c *controlController) TerminalConversationV2(ctx context.Context, address string, before, since *int64, limit int) (any, error) {
	return c.daemon.TerminalConversationV2(ctx, address, before, since, limit)
}

func (c *controlController) TerminalSubagentConversation(ctx context.Context, address, toolID string, before *int64, limit int) (any, error) {
	return c.daemon.TerminalSubagentConversation(ctx, address, toolID, before, limit)
}

func (c *controlController) ReadHerdrCoreImage(name string) ([]byte, string, error) {
	return c.daemon.ReadHerdrCoreImage(name)
}

func (c *controlController) StreamTerminalConversation(ctx context.Context, address string, fromOffset int64, emit func(string, any) error) error {
	return c.daemon.StreamTerminalConversation(ctx, address, fromOffset, true, emit)
}
