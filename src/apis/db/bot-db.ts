import { DB, QueryParameterSet } from 'sqlite';

import type { AIMemory, ContentEntry, ContentEntryRaw, Reminder, UserDataRaw, Warn, WarnRaw } from './db-defs.ts';

import type { Balance, Cooldown, Cooldowns } from './db-defs.ts';
import { contentFromRaw, warnFromRaw } from './db-defs.ts';

export type { ContentEntry, ContentEntryRaw, UserDataRaw, Warn, WarnRaw };
export type { Balance, Cooldown, Cooldowns };
export { contentFromRaw, warnFromRaw };

import User from './user.ts';
import { output } from '@/bot/logging.ts';

export interface DBRunResult {
    lastID: number | null;
    changes: number | null;
}

export class BotDatabase {
    protected raw: DB;

    constructor(dbPath: string) {
        this.raw = new DB(dbPath);
    }

    async init(): Promise<void> {
        await this.execSql(`
            CREATE TABLE IF NOT EXISTS users (
                user_id TEXT PRIMARY KEY,
                xp INTEGER DEFAULT 0,

                last_worked INTEGER DEFAULT 0,
                last_robbed INTEGER DEFAULT 0,
                last_slutted INTEGER DEFAULT 0,
                last_crimed INTEGER DEFAULT 0,
                last_collect_income INTEGER DEFAULT 0,
                last_email_sent INTEGER DEFAULT 0,
                last_used_image_gen INTEGER DEFAULT 0,

                signature TEXT,
                default_email_title TEXT,

                prestige_points INTEGER DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS user_active_games (
                user_id TEXT NOT NULL REFERENCES users(user_id),
                game_id TEXT NOT NULL,
                PRIMARY KEY (user_id, game_id)
            );

            CREATE TABLE IF NOT EXISTS economy (
                user_id TEXT PRIMARY KEY REFERENCES users(user_id),
                wallet_money INTEGER DEFAULT 0,
                bank_money INTEGER DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS warns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL REFERENCES users(user_id),
                moderator_id TEXT NOT NULL,
                reason_string TEXT NOT NULL,
                points INTEGER NOT NULL,
                expires_at INTEGER
            );

            CREATE TABLE IF NOT EXISTS user_items (
                user_id TEXT NOT NULL REFERENCES users(user_id),
                item_id TEXT NOT NULL,
                amount INTEGER DEFAULT 0,
                PRIMARY KEY (user_id, item_id)
            );

            CREATE TABLE IF NOT EXISTS email_security (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                enabled_domain TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS email_blacklist (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS user_purchases (
                user_id TEXT NOT NULL REFERENCES users(user_id),
                offer_id TEXT NOT NULL,
                amount INTEGER DEFAULT 0,
                PRIMARY KEY (user_id, offer_id)
            );

            CREATE TABLE IF NOT EXISTS alternative_accounts (
                primary_account TEXT NOT NULL REFERENCES users(user_id),
                alternative_account TEXT NOT NULL REFERENCES users(user_id),
                PRIMARY KEY (primary_account, alternative_account)
            );

            CREATE TABLE IF NOT EXISTS content_database (
                key TEXT NOT NULL,
                author_id TEXT NOT NULL REFERENCES users(user_id),
                content_url TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS ai_memories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                memory TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS non_discord_accounts (
                discord_account TEXT NOT NULL REFERENCES users(user_id),
                platform TEXT NOT NULL,
                external_account TEXT NOT NULL,
                PRIMARY KEY (discord_account, platform, external_account)
            );

            CREATE TABLE IF NOT EXISTS reminders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                for_user TEXT NOT NULL REFERENCES users(user_id),
                reminder TEXT NOT NULL,
                timestamp INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS dead_chat_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                message TEXT NOT NULL
            );
        `);

        try {
            await this.execSql('CREATE UNIQUE INDEX IF NOT EXISTS uniq_alt ON alternative_accounts(alternative_account)');
        } catch (e) {
            output.warn('Nie można utworzyć indeksu uniq_alt, usuń ręcznie duplikaty z alternative_accounts: ' + e);
        }
    }

    // ------------------ low-level helpers ------------------

    private processParams(params: unknown[]): unknown[] {
        return params.map((p) => {
            if (typeof p != "bigint") return p;

            let result = Number(p);
            if (!Number.isSafeInteger(result)) {
                output.warn("Invalid BigInt passed to processParams, params: " + params.join(', '));
                result = Number.MAX_SAFE_INTEGER;
            }
            return result;
        });
    }

    async runSql(sql: string, params: unknown[] = []): Promise<DBRunResult> {
        this.raw.query(sql, this.processParams(params) as QueryParameterSet);
        let lastID: number | null = null;
        let changes: number | null = null;

        const op = sql.trim().split(' ')[0].toUpperCase();
        if (op === 'INSERT') {
            const row = [...this.raw.queryEntries('SELECT last_insert_rowid()')][0];
            lastID = row ? Number(row["last_insert_rowid()"]) : null;
        }
        changes = this.raw.changes;

        return { lastID, changes };
    }

    execSql(sql: string): Promise<void> {
        this.raw.execute(sql);
        return Promise.resolve();
    }

    // deno-lint-ignore no-explicit-any
    selectOne<T = any>(sql: string, params: unknown[] = []): Promise<T | undefined> {
        const rows = [...this.raw.queryEntries(sql, this.processParams(params) as QueryParameterSet)];
        return Promise.resolve(rows[0] as T | undefined);
    }

    // deno-lint-ignore no-explicit-any
    selectOneSync<T = any>(sql: string, params: unknown[] = []): T | undefined {
        const rows = [...this.raw.queryEntries(sql, this.processParams(params) as QueryParameterSet)];
        return rows[0] as T | undefined;
    }

    // deno-lint-ignore no-explicit-any
    selectMany<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
        const rows = [...this.raw.queryEntries(sql, this.processParams(params) as QueryParameterSet)];
        return Promise.resolve(rows as T[]);
    }

    // ------------------ generic utils ------------------

    private transactionQueue: Promise<unknown> = Promise.resolve();

    transaction<T>(fn: () => Promise<T>): Promise<T> {
        const result = this.transactionQueue.then(() => this.runTransaction(fn));
        this.transactionQueue = result.catch(() => {});
        return result;
    }

    private async runTransaction<T>(fn: () => Promise<T>): Promise<T> {
        await this.execSql('BEGIN');
        try {
            const result = await fn();
            await this.execSql('COMMIT');
            return result;
        } catch (e) {
            await this.execSql('ROLLBACK');
            throw e;
        }
    }

    async userExists(userId: string): Promise<boolean> {
        const alt_entry = await this.selectOne(`SELECT * FROM alternative_accounts WHERE alternative_account = ?`, [userId]);
        if (alt_entry) userId = alt_entry.primary_account;

        const row = await this.selectOne(
            `SELECT user_id FROM users WHERE user_id = ?`,
            [userId],
        );
        return !!row;
    }

    async ensureUserExists(userId: string) {
        const alt_entry = await this.selectOne(`SELECT * FROM alternative_accounts WHERE alternative_account = ?`, [userId]);
        if (alt_entry) userId = alt_entry.primary_account;

        await this.runSql(
            `INSERT INTO users (user_id)
            VALUES (?)
            ON CONFLICT(user_id) DO NOTHING`,
            [userId],
        );
        await this.runSql(
            `INSERT INTO economy (user_id)
            VALUES (?)
            ON CONFLICT(user_id) DO NOTHING`,
            [userId],
        );
    }

    protected async selectTop(
        column: string,
        limit: number | null = null,
        tableName: string = 'users',
    ): Promise<string[]> {
        const sql = `
            SELECT user_id
            FROM ${tableName}
            ORDER BY ${column} DESC
            ${limit ? 'LIMIT ?' : ''}
        `;
        const params = limit ? [limit] : [];
        const rows = await this.selectMany<{ user_id: string }>(sql, params);
        return rows.map((r) => r.user_id);
    }

    readonly economy = {
        getTopWallet: async (max: number | null = null): Promise<User[]> => {
            const ids = await this.selectTop('wallet_money', max, 'economy');
            return ids.map((id) => new User(id));
        },

        getTopBank: async (max: number | null = null): Promise<User[]> => {
            const ids = await this.selectTop('bank_money', max, 'economy');
            return ids.map((id) => new User(id));
        },

        getTopTotal: async (max: number | null = null): Promise<User[]> => {
            const sql = `SELECT user_id FROM economy
                 ORDER BY (wallet_money + bank_money) DESC
                 ${max ? 'LIMIT ?' : ''}`;
            const params = max ? [max] : [];
            const rows = await this.selectMany<{ user_id: string }>(sql, params);
            return rows.map((r) => new User(r.user_id));
        },
    };

    readonly platforms = {
        addAccount: async (platform: string, discord: string, external: string) => {
            this.runSql("INSERT INTO non_discord_accounts VALUES (?, ?, ?)", [discord, platform, external]);
        },
        getExternalAccount: async (platform: string, discord: string) => {
            return this.selectOne<{ external_account: string; }>("SELECT * FROM non_discord_accounts WHERE discord_account = ? AND platform = ?", [discord, platform]);
        },
        getDiscordAccount: async (platform: string, external: string) => {
            return this.selectOne<{ discord_account: string; }>("SELECT * FROM non_discord_accounts WHERE external_account = ? AND platform = ?", [external, platform]);
        }
    };

    readonly leveling = {
        getTop: async (max: number | null = null): Promise<User[]> => {
            const ids = await this.selectTop('xp', max, 'users');
            return ids.map((id) => new User(id));
        },
    };

    readonly prestige = {
        getTop: async (max: number | null = null): Promise<User[]> => {
            const ids = await this.selectTop('prestige_points', max, 'users');
            return ids.map((id) => new User(id));
        },
    };

    readonly warns = {
        getAll: async (max: number | null = null): Promise<Warn[]> => {
            const rows = await this.selectMany<WarnRaw>(
                `SELECT * FROM warns ${max ? 'LIMIT ?' : ''}`,
                max ? [max] : [],
            );
            return rows.map(warnFromRaw);
        },
    };

    readonly ai = {
        getMemories: async (data: { limit?: number; offset?: number }): Promise<AIMemory[]> => {
            let sql = 'SELECT id, memory FROM ai_memories';
            const params: number[] = [];
            if (data.limit) {
                sql += ' LIMIT ?';
                params.push(data.limit);
            }
            if (data.offset) {
                sql += ' OFFSET ?';
                params.push(data.offset);
            }
            return await this.selectMany<AIMemory>(sql, params);
        },
        saveMemory: async (memory: string, associatedWithUserId?: string) => {
            const finalMemory = (associatedWithUserId ? `Powiązane z użytkownikiem o ID: ${associatedWithUserId}\n` : '') + memory;
            return await this.runSql('INSERT INTO ai_memories (memory) VALUES (?)', [finalMemory]);
        },
    };

    readonly content = {
        addEntry: async (authorId: string, contentUrl: string, key: string): Promise<void> => {
            await this.ensureUserExists(authorId);

            if (await this.selectOne("SELECT * FROM content_database WHERE content_url = ? AND key = ?", [contentUrl, key]))
                return;
            await this.runSql(
                `INSERT INTO content_database (author_id, content_url, key) VALUES (?, ?, ?)`,
                [authorId, contentUrl, key],
            );
        },

        getRandomEntry: async (key: string): Promise<ContentEntry | undefined> => {
            const row = await this.selectOne<ContentEntryRaw>(
                `SELECT * FROM content_database WHERE key = ? ORDER BY RANDOM() LIMIT 1`,
                [key],
            );
            return row ? contentFromRaw(row) : undefined;
        },

        getEntriesByUser: async (userId: string, key: string): Promise<ContentEntry[]> => {
            const rows = await this.selectMany<ContentEntryRaw>(
                `SELECT * FROM content_database WHERE author_id = ? AND key = ?`,
                [userId, key],
            );
            return rows.map(contentFromRaw);
        },

        batchAddEntries: async (entries: ContentEntry[]): Promise<void> => {
            if (entries.length === 0) return;

            const userIds = [...new Set(entries.map((e) => e.authorId))];
            for (const userId of userIds) {
                await this.ensureUserExists(userId);
            }

            await this.transaction(async () => {
                for (const entry of entries) {
                    await this.runSql(
                        `INSERT INTO content_database (author_id, content_url, key) VALUES (?, ?, ?)`,
                        [entry.authorId, entry.contentUrl, entry.key],
                    );
                }
                return Promise.resolve();
            });
        },
        clear: async (key: string, userId?: string): Promise<void> => {
            await this.reset.content(key, userId);
        },
    };

    readonly reminders = {
        getReminders: async (): Promise<Reminder[]> => {
            return db.selectMany<Reminder>("SELECT * FROM reminders");
        },
        addReminder: async (target: string, reminder: string, date: number) => {
            return db.runSql("INSERT INTO reminders (for_user, reminder, timestamp) VALUES (?, ?, ?)", [ target, reminder, date ]);
        },
        deleteReminder: async (id: number) => {
            return db.runSql("DELETE FROM reminders WHERE id = ?", [id])
        }
    };

    readonly deadchat = {
        add: async (message: string) => {
            await this.runSql(`INSERT INTO dead_chat_messages (message) VALUES (?)`, [message]);
        },
        had: async (message: string): Promise<boolean> => {
            const row = await this.selectOne<{ message: string }>(
                `SELECT message FROM dead_chat_messages WHERE message = ?`,
                [message]
            );
            return !!row;
        },
        count: async (): Promise<number> => {
            const row = await this.selectOne<{ count: number }>(
                `SELECT COUNT(*) as count FROM dead_chat_messages`
            );
            return row?.count ?? 0;
        }
    };

    readonly reset = {
        content: async (key: string, userId?: string): Promise<void> => {
            if (userId) {
                await this.runSql(`DELETE FROM content_database WHERE author_id = ? AND key = ?`, [userId, key]);
            } else {
                await this.runSql(`DELETE FROM content_database WHERE key = ?`, [key]);
            }
        },

        economy: async (userId?: string): Promise<void> => {
            if (userId) {
                await this.runSql(`UPDATE economy SET wallet_money = 0, bank_money = 0 WHERE user_id = ?`, [userId]);
            } else {
                await this.runSql(`UPDATE economy SET wallet_money = 0, bank_money = 0`);
            }
        },

        inventory: async (userId?: string): Promise<void> => {
            if (userId) {
                await this.runSql(`DELETE FROM user_items WHERE user_id = ?`, [userId]);
            } else {
                await this.runSql(`DELETE FROM user_items`);
            }
        },

        leveling: async (userId?: string): Promise<void> => {
            if (userId) {
                await this.runSql(`UPDATE users SET xp = 0 WHERE user_id = ?`, [userId]);
            } else {
                await this.runSql(`UPDATE users SET xp = 0`);
            }
        },

        prestige: async (userId?: string): Promise<void> => {
            if (userId) {
                await this.runSql(`UPDATE users SET prestige_points = 0 WHERE user_id = ?`, [userId]);
            } else {
                await this.runSql(`UPDATE users SET prestige_points = 0`);
            }
        },

        cooldowns: async (userId?: string): Promise<void> => {
            const sql = `
                UPDATE users SET
                last_worked = 0,
                last_robbed = 0,
                last_slutted = 0,
                last_crimed = 0,
                last_email_sent = 0
                ${userId ? 'WHERE user_id = ?' : ''}
            `;
            await this.runSql(sql, userId ? [userId] : []);
        },

        warns: async (userId?: string): Promise<void> => {
            if (userId) {
                await this.runSql(`DELETE FROM warns WHERE user_id = ?`, [userId]);
            } else {
                await this.runSql(`DELETE FROM warns`);
            }
        },

        aiMem: async (userId?: string): Promise<void> => {
            if (userId) {
                await db.runSql(`DELETE FROM ai_memories WHERE instr(memory, ?) > 0`, [ userId ]);
            } else {
                await db.runSql(`DELETE FROM ai_memories`);
            }
        },

        all: async (userId?: string): Promise<void> => {
            await this.reset.economy(userId);
            await this.reset.inventory(userId);
            await this.reset.leveling(userId);
            await this.reset.cooldowns(userId);
            await this.reset.warns(userId);
            await this.reset.prestige(userId);
            await this.reset.aiMem(userId);
            // i think it's better not to do this for now
            //await this.reset.music(userId);
        },
    };
}

export const db = new BotDatabase('bot.db');










































































// let the hamsters go free
