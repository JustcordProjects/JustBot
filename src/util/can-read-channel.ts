import * as dsc from 'discord.js';

export function canReadChannel(channel: dsc.GuildBasedChannel, member: dsc.GuildMember): boolean {
    if (channel.type === dsc.ChannelType.PrivateThread) return false;
    return channel.permissionsFor(member)?.has(['ViewChannel', 'ReadMessageHistory']) ?? false;
}
