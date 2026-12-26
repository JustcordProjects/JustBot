import { GuildTextBasedChannel } from 'discord.js';
import { ReplyEmbed } from '@/apis/translations/reply-embed.ts';
import { PredefinedColors } from '@/util/color.ts';

import { client } from '@/client.ts';
import { cfg } from '@/bot/cfg.ts';
import { db } from '@/apis/db/bot-db.ts';

import logError from '@/util/log-error.ts';
import m        from '@/util/mentions.ts';

export async function reminderHandler() {
    try {
        const general = await client.channels.fetch(cfg.channels.general.general) as GuildTextBasedChannel;

        for (const reminder of await db.reminders.getReminders()) {
            if (reminder.timestamp > Date.now()) continue;

            try {
                await general.send({
                    embeds: [
                        new ReplyEmbed()
                            .setTitle("💡 Przypomnienie!")
                            .setDescription(
                                `Pragnę przypomnieć szanownemu użytkownikowi o tym, że nadszedł czas wykonania pewnej czynności. A ta czynność to:\n\n` +
                                reminder.reminder
                                    .split('\n')
                                    .map((l) => `> ${l}`)
                                    .join('\n')
                                    .slice(0, 3500)
                            )
                            .setColor(PredefinedColors.Gold)
                    ],
                    content: m.user(reminder.for_user),
                });
                await db.reminders.deleteReminder(reminder.id);
            } catch (e) {
                logError('stdwarn', e, `Reminder handler (id ${reminder.id})`);
            }
        }
    } catch (e) {
        logError('stdwarn', e, 'Reminder handler');
    } finally {
        setTimeout(reminderHandler, 30 * 1000);
    }
}
