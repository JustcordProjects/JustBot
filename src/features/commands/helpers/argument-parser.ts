import { Category, Command, CommandArgType, CommandArgument, CommandValuableArgument } from '@/bot/command.ts';

import * as dsc from 'discord.js';

import parseTimestamp from '@/util/parse-timestamp.ts';
import findCommand from '@/util/cmd/find-command.ts';
import User from '@/apis/db/user.ts';
import { canReadChannel } from '@/util/can-read-channel.ts';
import Money from '@/util/money.ts';
import { NumberParseError } from '@/util/math/parse.ts';

import { ArgMustBeSomeTypeError, MissingRequiredArgError } from '../defs/errors.ts';
import { flatTypesToUnion } from './flat-types.ts';

export type ParsedRawArgument =
    | { type: 'text'; precedingWhitespace: string; value: string }
    | { type: 'code'; precedingWhitespace: string; value: string; lang?: string };

function getTrailingValue(args: ParsedRawArgument[]): string {
    return args.map((arg) => arg.precedingWhitespace + arg.value).join('').trimStart();
}

async function parseUser(raw: string, name: string, context?: ParserContext): Promise<dsc.GuildMember | null> {
    try {
        if (context?.interaction) {
            const memberStr = (context.interaction as dsc.ChatInputCommandInteraction).options.getString(name);
            if (!memberStr) return null;
            const id = memberStr.replace(/[<@!>]/g, '');
            return await context.interaction.guild!.members.fetch(id).catch(() => null);
        } else if (context?.msg) {
            const id = raw.replace(/[<@!>]/g, '');
            return await context.msg.guild!.members.fetch(id).catch(() => null);
        }
    } catch {
        return null;
    }
    return null;
}

async function tryParseUserMentionOrRef(_decl: CommandArgument, context?: ParserContext): Promise<dsc.GuildMember | null> {
    const refMessage = await tryParseMessageRef(context);
    if (refMessage && context?.msg?.guild) {
        return await context.msg.guild.members.fetch(refMessage.author.id).catch(() => null);
    }

    return null;
}

async function parseMessage(raw: string, context?: ParserContext): Promise<dsc.Message | null> {
    try {
        const match = raw.match(/https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)/);
        if (!match) return null;

        const [_url, guildId, channelId, messageId] = match;

        const guild = context?.guild ?? context?.msg?.guild;
        if (!guild || guild.id !== guildId) return null;

        const userId = context?.msg?.author.id ?? context?.interaction?.user.id;
        if (!userId) return null;
        const member = await guild.members.fetch(userId);

        const channel = await guild.channels.fetch(channelId);
        if (!channel || !channel.isTextBased() || !canReadChannel(channel, member)) return null;

        return await (channel as dsc.TextChannel | dsc.ThreadChannel).messages.fetch(messageId);
    } catch {
        return null;
    }
}

async function tryParseMessageRef(context?: ParserContext): Promise<dsc.Message | null> {
    if (context?.msg && context.msg.reference) {
        try {
            const refMessageId = context.msg.reference.messageId;
            if (!refMessageId) return null;
            const refChannelId = context.msg.reference.channelId;

            const channel = await context.msg.guild!.channels.fetch(refChannelId);
            if (channel && channel.isTextBased()) {
                return await (channel as dsc.TextChannel | dsc.ThreadChannel).messages.fetch({ message: refMessageId, force: false });
            }
        } catch {
            return null;
        }
    }

    return null;
}

export interface ParserContext {
    msg?: dsc.Message;
    guild?: dsc.Guild;
    interaction?: dsc.CommandInteraction;
    cmd?: Command;
    commands?: Map<Category, Command[]>;
}

async function tryParseArg(
    type: CommandArgType,
    raw: ParsedRawArgument,
    argIndex: number,
    rawArgs: ParsedRawArgument[],
    decl: CommandArgument,
    context?: ParserContext,
): Promise<CommandValuableArgument | null> {
    if (type.base == 'union') return null;

    if (raw.type == 'code') {
        const isCodeType = type.base == 'code';
        const isAllowedString = type.base == 'string' && type.allowCodeBlock;

        if (!isCodeType && !isAllowedString) {
            return null;
        }
    }

    switch (type.base) {
        case 'string': {
            const val = type.trailing ? getTrailingValue(rawArgs.slice(argIndex)) : raw.value;
            return { ...decl, type, value: val } as CommandValuableArgument;
        }
        case 'enum': {
            const val = type.trailing ? getTrailingValue(rawArgs.slice(argIndex)) : raw.value;
            const found = type.options.find((o) => o.toLowerCase() == val.toLowerCase());
            if (!found) {
                return null;
            }
            return { ...decl, type, value: found } as CommandValuableArgument;
        }

        case 'code': {
            const lang = raw.type == 'code' ? raw.lang : undefined;
            const src = type.trailing ? getTrailingValue(rawArgs.slice(argIndex)) : raw.value;
            return { ...decl, type, value: { lang, src } } as CommandValuableArgument;
        }

        case 'int': {
            const isInt = /^-?\d+$/.test(raw.value);
            if (!isInt) return null;

            const val = parseInt(raw.value);
            if (!Number.isSafeInteger(val)) return null;
            if (val < 0) return null;

            return { ...decl, type, value: BigInt(val) } as CommandValuableArgument;
        }
        case 'float': {
            const isFloat = /^-?\d+(\.\d+)?$/.test(raw.value);
            if (!isFloat) return null;

            const val = parseFloat(raw.value);
            if (val < 0) return null;

            return { ...decl, type, value: val } as CommandValuableArgument;
        }

        case 'money': {
            const input = raw.value.trim().toLowerCase();
            const invokerId = context?.interaction?.user.id ?? context?.msg?.author.id;

            if (type.source && (input == 'all' || input.endsWith('%')) && invokerId) {
                const balance = await new User(invokerId).economy.getBalance();
                const sourceMoney = type.source == 'wallet' ? balance.wallet : balance.bank;

                if ((input == 'all' || input.endsWith('%')) && sourceMoney.isNegative()) return null;

                if (input == 'all') {
                    return { ...decl, type, value: sourceMoney.clone() } as CommandValuableArgument;
                }

                const percentMatch = input.match(/^(\d+(?:[.,]\d+)?)%$/);
                if (percentMatch) {
                    const percent = parseFloat(percentMatch[1].replace(',', '.')) / 100;
                    const amountCents = (sourceMoney.asCents() * BigInt(Math.round(percent * 10000))) / 10000n;
                    return { ...decl, type, value: Money.fromCents(amountCents) } as CommandValuableArgument;
                }
            }

            try {
                const parsed = Money.parse(raw.value);
                if (parsed.isNegative()) return null;
                return { ...decl, type, value: parsed } as CommandValuableArgument;
            } catch (e) {
                if (e instanceof NumberParseError) return null;
                throw e;
            }
        }

        case 'timestamp': {
            const ts = parseTimestamp(raw.value);
            if (!ts) return null;
            return { ...decl, type, value: ts } as CommandValuableArgument;
        }

        case 'user-mention': {
            const user = await parseUser(raw.value, decl.name, context);
            if (!user) return null;
            return { ...decl, type, value: user } as CommandValuableArgument;
        }

        case 'role-mention': {
            const match = raw.value.match(/^<@&(\d+)>$/);
            const roleId = match?.[1];
            let role: dsc.Role | null = null;

            if (roleId && (context?.guild || context?.msg?.guild)) {
                const guild = context?.guild ?? context?.msg?.guild!;
                role = context?.msg?.mentions.roles?.get(roleId) ?? guild.roles.cache.get(roleId) ?? null;
            }
            if (!role) return null;
            return { ...decl, type, value: role } as CommandValuableArgument;
        }

        case 'channel-mention': {
            const match = raw.value.match(/^<#(\d+)>$/);
            const channelID = match?.[1];
            let channel: dsc.GuildChannel | null = null;

            if (channelID && (context?.guild || context?.msg?.guild)) {
                const guild = context?.guild ?? context?.msg?.guild!;
                const foundChannel = context?.msg?.mentions.channels?.get(channelID) ?? guild.channels.cache.get(channelID);
                if (foundChannel && foundChannel instanceof dsc.GuildChannel) {
                    channel = foundChannel;
                }
            }
            if (!channel) return null;
            return { ...decl, type, value: channel } as CommandValuableArgument;
        }

        case 'command-ref': {
            if (!context?.commands) return null;
            const res = findCommand(raw.value, context.commands);
            if (!res) return null;
            return { ...decl, type, value: res.command } as CommandValuableArgument;
        }

        case 'message-ref': {
            const msg = await parseMessage(raw.value, context);
            if (!msg) return null;
            return { ...decl, type, value: msg } as CommandValuableArgument;
        }

        default:
            return null;
    }
}

export async function parseArgs(
    rawArgs: ParsedRawArgument[],
    declaredArgs: CommandArgument[],
    context?: ParserContext,
): Promise<CommandValuableArgument[]> {
    const parsedArgs: CommandValuableArgument[] = [];

    let argIndex = 0;

    for (let declIndex = 0; declIndex < declaredArgs.length; ++declIndex) {
        const decl: CommandArgument = declaredArgs[declIndex];
        const raw: ParsedRawArgument | undefined = rawArgs[argIndex];

        const types = flatTypesToUnion(decl.type);
        let success = false;
        let consumedRaw = false;

        for (const typeObj of types) {
            const handleParsed = (value: unknown, consumed: boolean) => {
                parsedArgs.push({
                    ...decl,
                    type: typeObj,
                    value,
                } as CommandValuableArgument);

                success = true;
                consumedRaw = consumed;
            };

            if (typeObj.base === 'user-mention' && typeObj.includeRefMessageAuthor) {
                const userFromRaw = raw ? await parseUser(raw.value, decl.name, context) : null;
                const user = userFromRaw ?? await tryParseUserMentionOrRef(decl, context);

                if (user) {
                    handleParsed(user, !!userFromRaw);
                    break;
                }
            } else if (typeObj.base === 'message-ref' && typeObj.includeRefMessage) {
                const msgFromRaw = raw ? await parseMessage(raw.value, context) : null;
                const msg = msgFromRaw ?? await tryParseMessageRef(context);

                if (msg) {
                    handleParsed(msg, !!msgFromRaw);
                    break;
                }
            } else {
                if (!raw) continue;

                const result = await tryParseArg(typeObj, raw, argIndex, rawArgs, decl, context);
                if (result) {
                    parsedArgs.push(result);
                    if ('trailing' in typeObj && typeObj.trailing) {
                        return parsedArgs;
                    }
                    success = true;
                    consumedRaw = true;
                    break;
                }
            }
        }

        if (success) {
            if (consumedRaw) argIndex++;
        } else {
            if (decl.optional) {
                parsedArgs.push({ ...decl } as CommandValuableArgument);
                continue;
            }
            if (!raw) throw new MissingRequiredArgError(decl.name, decl.type);
            throw new ArgMustBeSomeTypeError(decl.name, decl.type);
        }
    }

    return parsedArgs;
}
