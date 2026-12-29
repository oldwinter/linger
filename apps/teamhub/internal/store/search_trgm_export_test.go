package store

// SearchTenantMessagesForAccountSQLForTest exposes the sqlc-generated query
// text for prepared-statement EXPLAIN tests in package store_test.
const SearchTenantMessagesForAccountSQLForTest = searchTenantMessagesForAccount

// SearchTenantMessagesForAccountArgsForTest returns positional SQL arguments in
// the exact parameter order of SearchTenantMessagesForAccountSQLForTest.
func SearchTenantMessagesForAccountArgsForTest(arg SearchTenantMessagesForAccountParams) []any {
	return []any{
		arg.Cursor,
		arg.AccountID,
		arg.RoomID,
		arg.TenantID,
		arg.Query,
		arg.PageLimit,
	}
}
