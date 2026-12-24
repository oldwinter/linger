package dev.oldwinter.lingerx.core

import android.database.sqlite.SQLiteDatabase
import java.io.File

// Only for an interrupted pairing with a pre-creation receipt. Do not open
// the live Go database, read user columns, or let Android delete a corrupt DB.
internal fun emptyPairStore(file: File): Boolean = runCatching {
    if (!file.isFile || android.system.OsConstants.S_ISLNK(android.system.Os.lstat(file.path).st_mode)) return false
    val flags = SQLiteDatabase.OPEN_READONLY or SQLiteDatabase.NO_LOCALIZED_COLLATORS
    SQLiteDatabase.openDatabase(file.path, null, flags, { }).use { db ->
        val tables = db.rawQuery("SELECT name FROM sqlite_master WHERE type='table'", null).use { rows ->
            buildSet { while (rows.moveToNext()) add(rows.getString(0)) }
        }
        // Android's SQLite need not load Go's FTS5 module. Inspect its actual
        // content and index tables, excluding the empty index header records.
        val required = setOf("schema_migrations", "rooms", "messages", "outbox_queue",
            "helper_recovered_drafts", "search_fts_content", "search_fts_data")
        if (!tables.containsAll(required)) return false
        val checks = tables.mapNotNull { name ->
            if (!name.matches(Regex("[a-z_0-9]+"))) return false
            when (name) {
                "schema_migrations", "search_fts", "search_fts_config" -> null
                "search_fts_data" -> "SELECT 1 FROM search_fts_data WHERE id NOT IN (1,10)"
                else -> "SELECT 1 FROM \"$name\""
            }
        }
        db.rawQuery(checks.joinToString(" UNION ALL ") + " LIMIT 1", null).use { !it.moveToFirst() }
    }
}.getOrDefault(false)
