import {
    ActionRowBuilder, ButtonBuilder, ButtonInteraction, ButtonStyle,
    ComponentType, StringSelectMenuBuilder, StringSelectMenuInteraction,
} from 'discord.js';

import {
    addLvlRole, xpToLevel
} from '@/bot/level.ts';

import { Command } from '@/bot/command.ts';
import { CommandFlags } from '@/bot/command/misc.ts';
import { CommandPermissions } from '@/bot/command/permissions.ts';
import { ReplyEmbed } from '@/apis/translations/reply-embed.ts';
import { PredefinedColors } from '@/util/color.ts';

import { db } from '@/apis/db/bot-db.ts';
import { client } from '@/client.ts';
import { assert } from '@std/assert';

import User     from '@/apis/db/user.ts';
import logError from '@/util/log-error.ts';
import m        from '@/util/mentions.ts';

function getMainAccount(id: string) {
    try {
        return client.users.fetch(id);
    } catch {
        return null;
    }
}

export default {
    name: 'manage-accounts',
    aliases: ['account'],

    description: {
        main: 'Zarządzaj swoimi wszystkimi kontami połączonymi w JustBocie.',
        short: 'Zarządzaj swoimi multikontami.'
    },
    expectedArgs: [],

    flags: CommandFlags.Unsafe,
    permissions: CommandPermissions.everyone(),

    async execute(api) {
        const altAccs = (await Promise.all(
            (await api.executor.fetchAlternativeAccounts())
                .map(async (id) => { try { return await client.users.fetch(id); } catch (e) { logError('stdwarn', e, 'Alternative account fetching'); return null; } })
        )).filter((u) => u !== null);

        const mainAcc = await getMainAccount(api.executor.id);
        assert(mainAcc != null);

        const msg = await api.reply({
            embeds: [
                new ReplyEmbed()
                    .setColor(PredefinedColors.Aqua)
                    .setTitle('🦾 Twoja grupa kont')
                    .setDescription([
                        'Oto wszystkie konta, które połączyłeś w naszym rewolucyjnym bocie. Współdzielisz pomiędzy nimi pieniądze na ekonomii, poziom i dużo różnego rodzaju stanu.',
                        '',
                        `**Główne konto:** \`${mainAcc.username ?? 'nieznane'}\``,
                        altAccs.length > 0
                            ? `**Twoje multikonta:** \`${altAccs.map((a) => a.username).join('`, `')}\``
                            : '**Nie posiadasz multikont.** Możesz je dodać za pomocą komendy `add-primary-account`.'
                    ].join('\n'))
                    .setThumbnail(mainAcc.displayAvatarURL() ?? client.user!.displayAvatarURL())
            ],
            components: [
                new ActionRowBuilder<ButtonBuilder>()
                    .addComponents([
                        new ButtonBuilder()
                            .setCustomId('move-primary')
                            .setStyle(ButtonStyle.Primary)
                            .setLabel('Zmień główne konto'),
                        new ButtonBuilder()
                            .setCustomId('leave-group')
                            .setStyle(ButtonStyle.Danger)
                            .setLabel('Opuść grupę')
                    ])
            ]
        });

        const filter = (i: ButtonInteraction | StringSelectMenuInteraction) => [...altAccs, mainAcc].filter(Boolean).map(u => u!.id).includes(i.user.id);
        const collector = msg.createMessageComponentCollector<ComponentType.Button | ComponentType.StringSelect>({ filter, time: 90000 });

        let leavingUserId: string | null = null;

        collector.on('collect', async (i) => {
            if (i.customId !== 'add-external-account-user-sel') i.deferUpdate();

            if (
                [ 'leave-group', 'leave-group-final', 'move-primary', 'move-primary-selected' ].includes(i.customId) &&
                altAccs.length <= 0
            ) {
                return await msg.edit({
                    embeds: [
                        api.log.getErrorEmbed(
                            'Nie masz tu altów.',
                            'Te funkcje są dozwolone tylko dla osób, które posiadają tu alternatywne konta.')
                    ],
                    components: []
                });
            }

            if (i.customId == 'leave-group' && i.isButton()) {
                if (api.executor.id == i.user.id) {
                    return await msg.edit({
                        embeds: [
                            api.log.getErrorEmbed(
                                'Masz problem',
                                'Jako główne konto nie możesz opuścić grupy multikont. Najpierw musisz przenieść tę pozycję na inne konto.')
                        ],
                        components: [],
                    });
                }

                leavingUserId = i.user.id;

                await msg.edit({
                    embeds: [
                        api.log.getWarnEmbed(
                            'Zamierzasz zresetować cały swój progress!',
                            `Kiedy dodałeś te konto jako alta użytkownika ${m.user(mainAcc)}, nieodwracalnie przekazałeś cały swój progress na rzecz tego konta. **Jeżeli teraz opuścisz grupę, stracisz dostęp do Twojego postępu i będziesz musiał zaczynać od nowa**. Czy na pewno chcesz to zrobić?`
                        ),
                    ],
                    components: [
                        new ActionRowBuilder<ButtonBuilder>()
                            .addComponents([
                                new ButtonBuilder()
                                    .setCustomId('leave-group-final')
                                    .setStyle(ButtonStyle.Danger)
                                    .setLabel('Potwierdź'),
                                new ButtonBuilder()
                                    .setCustomId('cancel')
                                    .setStyle(ButtonStyle.Secondary)
                                    .setLabel('Anuluj')
                            ])
                    ]
                })
            } else if (i.customId == 'leave-group-final' && i.isButton()) {
                if (i.user.id !== leavingUserId || i.user.id === api.executor.id) return;

                const removed = await db.runSql("DELETE FROM alternative_accounts WHERE alternative_account = ?", [i.user.id]);
                if (!removed.changes) return;

                // very scary
                await db.reset.all(i.user.id);
                await addLvlRole(i.guild!, 1, i.user.id);

                return await msg.edit({
                    embeds: [
                        api.log.getSuccessEmbed(
                            'Proszę bardzo',
                            `Pomyślnie opuściłeś grupę. Nie jesteś już uznawany za alta użytkownika ${m.user(mainAcc.id)}`,
                        ),
                    ],
                    components: []
                });
            } else if (i.customId == 'move-primary' && i.isButton()) {
                return await msg.edit({
                    embeds: [
                        api.log.getInfoEmbed('Wybierz konto', 'Musisz wybrać konto, które stanie się Twoim nowym głównym kontem. Zrób to, wybierając je z listy poniżej.')
                    ],
                    components: [
                        new ActionRowBuilder<StringSelectMenuBuilder>()
                            .addComponents([
                                new StringSelectMenuBuilder()
                                    .setPlaceholder('Wybierz konto')
                                    .setCustomId('move-primary-selected')
                                    .setOptions(altAccs.map((ac) => { return { label: ac.displayName, description: `${ac.username} (id: ${ac.id})`, value: ac.id }; }))
                            ])
                    ]
                });
            } else if (i.customId == 'cancel' && i.isButton()) {
                return await msg.edit({
                    embeds: [ api.log.getWarnEmbed('Anulowano', 'Operacja nie została zfinalizowana.') ],
                    components: []
                });
            } else if (i.customId == 'move-primary-selected' && i.isStringSelectMenu()) {
                db.transaction(async () => {
                    const old_primary = api.executor;

                    // removing records
                    db.runSql("UPDATE alternative_accounts SET primary_account = ? WHERE primary_account = ?", [ i.values[0], old_primary.id ]);
                    db.runSql("UPDATE alternative_accounts SET alternative_account = ? WHERE primary_account = ? AND alternative_account = ?", [ old_primary.id, i.values[0], i.values[0] ]);

                    const new_primary = new User(i.values[0]);

                    // updating data
                    await new_primary.leveling.addXP(await old_primary.leveling.getXP());
                    await addLvlRole(api.guild!, xpToLevel(await new_primary.leveling.getXP()), i.user.id);
                    const economyBalance = await old_primary.economy.getBalance();
                    new_primary.economy.addBankMoney(economyBalance.bank.add(economyBalance.wallet));
                    new_primary.prestige.addPoints(await old_primary.prestige.getPoints());

                    // very scary
                    await db.reset.all(old_primary.id);
                });

                await msg.edit({
                    embeds: [ api.log.getSuccessEmbed("Przeniesiono.", `Od teraz to ${i.values[0]} jest Twoim głównym kontem.`) ],
                    components: []
                });
            }
        })

        collector.on('end', async (_, reason) => {
            if (reason === 'time') {
                await msg.edit({
                    components: [],
                }).catch(() => {});
            }
        });
    },
} satisfies Command;
