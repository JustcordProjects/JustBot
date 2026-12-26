import { addExperiencePoints } from '@/bot/level.ts';
import { type Action, type MessageEventCtx, PredefinedActionEventTypes } from '@/features/actions.ts';
import { PredefinedColors } from '@/util/color.ts';
import { mkMessageReferenceEmbed } from '@/bot/templates/message-reference.ts';
import { starRepository } from '@/apis/github/github.ts';
import logError from '@/util/log-error.ts';
import User from '@/apis/db/user.ts';
import { canReadChannel } from '@/util/can-read-channel.ts';
import { cfg } from '@/bot/cfg.ts';

export const basicMsgCreateActions: Action<MessageEventCtx> = {
    name: 'others/basic-msg-create-actions',
    constraints: [() => true],
    activatesOn: PredefinedActionEventTypes.OnMessageCreate,
    callbacks: [
        async (msg) => {
            if (!msg.inGuild()) return;

            // now goes leveling
            if (!msg.author.bot) await addExperiencePoints(msg);

            // prestige
            const prestigePoints = Math.floor(
                (msg.content?.length ?? 0) / cfg.features.prestige.messageLength.divider
            ) * cfg.features.prestige.messageLength.points;

            if (!msg.author.bot && prestigePoints > 0)
                await (new User(msg.author.id)).prestige.addPoints(prestigePoints);

            // easter egg
            if (msg.content.trim().toLowerCase() == 'eb') {
                msg.channel.send('https://i.iplsc.com/000AA4EQC5P4FTX6-C0.jpeg');
            }

            // quote bot
            await (async function () {
                if (msg.author.bot) return;
                if (
                    [cfg.commands.prefix, ...cfg.commands.alternativePrefixes]
                        .some((p) => msg.content.startsWith(p))
                ) return;

                const regex = /https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)/;
                const match = msg.content.match(regex);
                if (!match) return;
                const [, guildId, channelId, messageId] = match;
                if (guildId !== msg.guildId || !msg.member) return;

                const channel = await msg.guild.channels.fetch(channelId).catch(() => null);
                if (!channel?.isTextBased() || !canReadChannel(channel, msg.member)) return;

                await msg.reply({ embeds: [(await mkMessageReferenceEmbed({channelId, messageId}, { color: PredefinedColors.Fuchsia })).embed] });
            })();

            await (async function () {
                const regex = /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)/i;
                const match = msg.content.match(regex);
                if (!match) return;

                let [, owner, repo] = match;

                repo = repo.replace(/\.+$/, '').replace(/\.git$/, '');
                if (!repo) return;

                try {
                    const givenStar = await starRepository(owner, repo);
                    if (givenStar) await msg.reply(`dałem stara na ${owner}/${repo} btw`);
                } catch (e) {
                    logError('stdwarn', e, 'GitHub repo starring service');
                }
            })();
        },
    ],
};
