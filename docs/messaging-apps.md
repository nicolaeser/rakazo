# Chat apps

Message your bots from Microsoft Teams, Slack, Discord, Telegram, WhatsApp, iMessage, SMS, or
Feishu/Lark. Replies return to the same chat app.

**Settings → Messaging** shows the chat apps configured on your server. Self-hosted operators
set them up using the [messaging setup guide](./self-host-integrations.md#messaging-apps).

| Chat app         | Direct messages        | Groups and channels                             |
| ---------------- | ---------------------- | ----------------------------------------------- |
| Microsoft Teams  | Yes                    | Organization channels and group chats           |
| Slack            | Yes, after linking DMs | Workspace channels                              |
| Discord          | Yes                    | Connected server channels                       |
| Telegram         | Yes                    | Personal group linking; not broadcast channels  |
| iMessage and SMS | Yes                    | iMessage only, when supported by the connection |
| WhatsApp         | Yes                    | Not supported                                   |
| Feishu/Lark      | Yes                    | Not supported                                   |

## Link a bot to a chat app

1. Open **Settings → Messaging**.
2. Choose **Connect** next to the app. With more than one bot, pick the bot it should talk to.
3. Send the code shown from that app within 10 minutes.

From then on, messages you send there go to that bot's chat, and its replies come back to you there.
The conversation is the same one you see in the Rakazo app.

In direct messages, a voice note the chat app delivers as an audio file (Telegram, for example)
is transcribed when a voice provider that supports transcription is connected in **Voice**
settings; without one, the bot receives the audio file.

Large files may take a moment to reach the bot.

To move the app to another bot, choose **Change bot** and send the new code from the same
account; its group chats keep working. A bot answers one chat app at a time. To stop, choose
**Unlink**.

## Microsoft Teams

Your server operator supplies a custom Rakazo app for Teams. Your Microsoft 365 administrator may
need to upload and allow it in your organization's app catalog. A public Teams Store listing is
not required. Whether it works outside the operator's own organization has not been verified.

To message your bot directly, install the app and open its personal chat. In
**Settings → Messaging**, choose **Link DMs** next to Microsoft Teams; when Teams has no other row
there, the button reads **Connect**. With more than one bot, pick the bot it should talk to. Send
the code to the app in that chat within 10 minutes. Each person links their own Rakazo account
and bot; installing the shared app does not choose one bot for everyone.

Your personal chat is answered by your own bot once you link one. Until then, your
organization's bot answers it if the person who connected the organization turned that on (see
below); otherwise it does not answer ordinary messages.

To use a bot in channels and group chats, the organization has to be connected. Only a server admin,
chosen by your operator, who is also an owner of the Space you have open sees
**Add Microsoft Teams organization** in **Settings → Messaging**: Microsoft's sign-in shows that
someone belongs to an organization, not that they may connect it. Choose it and sign in with your
Microsoft work account. The sign-in finishes in the Rakazo web app, so on mobile, sign in to Rakazo
in the browser it opens if asked, then return to the app. The organization is then listed with the
bot that answers its channels and group chats: your first bot in the Space you had open. Add the app
to a team or a group chat and mention it. In a channel it replies in the thread of the message it
answers; in a group chat it replies in the chat. Without a connection, channels and group chats get
no answer, unless yours is your operator's own organization and they set a bot to answer its rooms.

The person who connects an organization holds it. Another server admin who connects it takes it
over: the earlier holder's connection ends, and the organization's channels and group chats start
again with the new holder's bot.

The menu on the organization's row has the rest:

- **Change bot** moves the organization to another of your bots in the same Space, and appears
  while that Space is open. Its channels and group chats start new conversations with that bot;
  the earlier ones stay with the old bot as history.
- **Answer unlinked DMs** has the organization's bot answer the personal chats of people in the
  organization who have not linked a bot of their own. It is off until you turn it on. Someone who
  links their own bot is answered by it from then on. Those chats belong to the organization's
  bot: everyone in its Space can read them, and the work runs on the account of the bot's owner.
  While the bot works on someone's message, what they send next waits, and one more reply answers
  it all.
- **Disconnect** gives the organization up. That stops replies in its channels and group chats;
  personal chats that people linked keep working.

Changing the bot and turning on **Answer unlinked DMs** take what connecting the organization
takes. If you could not connect it today, for example because you connected it before that took a
server admin or are no longer one, it keeps answering as it does, and you can still turn unlinked
DMs off or disconnect it.

Teammates only need to mention the app. To message a bot of their own, each links their own
personal chat as above. The bot uses its memory and notes only for your own messages, once you
have linked your personal chat; it answers everyone else the way it answers a group chat.

Pictures you paste reach the bot, and so do files you attach in its personal chat. It sends files
only in the personal chat, and only a still PNG or JPEG up to 1 MB and 1024 pixels a side; for
any other file it tells you it could not send it.

A [routine](./routines.md) can also start from a **Teams message**.

If installation says **Permissions needed**, ask your administrator to check that the app is
allowed for your account. Developer Portal previews also need **Upload custom apps** enabled in
your effective Teams app setup policy. Policy changes can take a few hours; see the
[Teams setup guide](./self-host-integrations.md#microsoft-teams).

## Slack

Choose **Connect** next to Slack to add Rakazo to your Slack workspace, then **Link DMs** so direct
messages reach your bot.

The bot uses its memory and notes only for your own messages: the Slack account that connected the
workspace or linked its DMs. It answers anyone else in the workspace, including guests and other
apps, the way it answers a group chat.

A [routine](./routines.md) can also start from a **Slack message**.

## Discord

Your operator sets up one Discord bot for everyone.

To message your bot directly, open a direct message with the Discord bot from a server it is in:
Discord delivers direct messages between you and a bot only while you share a server. In
**Settings → Messaging**, choose **Link DMs** next to Discord; where you cannot connect servers, the
button reads **Connect**. With more than one bot, pick the bot it should talk to. Send the code to
the Discord bot in that direct message within 10 minutes. Until you link it, the direct message
does not answer ordinary messages. Each person links their own Rakazo account and bot.

To use a bot in a server's channels, the server has to be connected. Only an owner of the Space you
have open sees **Add Discord server** in **Settings → Messaging**. Choose it, then pick the server
on Discord's page and confirm. Discord offers the servers where you may add a bot, which in
practice takes the **Manage Server** permission. The connection finishes in the Rakazo web app, so
on mobile, sign in to Rakazo in the browser it opens if asked, then return to the app. The server
is then listed with the bot that answers its channels: your first bot in the Space you had open.
Mention the bot in a channel to get an answer. It answers in the channel, or in the thread your
message was in. Channels of a server nobody connected get no answer, even when the bot is in that
server.

Who holds a server, a server admin taking it over, and **Change bot** in the menu on its row work as
for a [Teams organization](#microsoft-teams); neither a takeover nor a bot change takes the bot out
of the server. To take a server over, a server admin also needs Discord to let them add the bot
there. **Disconnect** gives the server up, and the bot then leaves it; to use it there again,
connect the server again. Direct messages people linked stay linked, and reach the bot while they
share another server with it. Discord has no **Answer unlinked DMs**, because its direct messages
name no server.

Teammates only need to mention the bot. To message a bot of their own, each links their own direct
messages as above. The bot uses its memory and notes only for your own messages, once you have
linked your direct messages; it answers everyone else the way it answers a group chat.

The bot sends files up to 20 MB each; for a larger one it tells you it could not send it. Discord
shows it typing for about ten seconds, in the channel, even when the answer takes longer.

A [routine](./routines.md) can also start from a **Discord message**.

## Telegram

Open the Telegram bot supplied by your server operator, start a chat, and send the link code.
If your server offers several Telegram bots, each can link to a different Rakazo bot.
For groups, follow the privacy-mode instructions below.

## iMessage and SMS

Send the link code to the number supplied by your server operator. SMS is direct-message only.
For iMessage, ask your operator whether the configured connection supports personal group linking.
Some shared numbers require you to message first before the bot can reply.

## WhatsApp

Open a direct chat with the WhatsApp number supplied by your server operator, then send the link
code. Group chats are not supported.

## Feishu/Lark

Open a direct chat with the Feishu or Lark app supplied by your server operator, then send the
link code. Group chats are not supported.

## Group chats

Personal group linking is available on Telegram and supported iMessage connections. Add the Telegram
bot or iMessage number to a group. The invite appears under **Requests** in
**Settings → Messaging**; choose **Approve** or **Decline**. Approved groups are listed under
**Conversations**, where you can **Leave** one at any time.

You can also answer an invite or a connection request by replying YES or NO to its message, within a
day and before anything else arrives from the line.

On Telegram and supported iMessage groups, linking is personal: each linked member gets
their own invite under **Requests**, and messages from approved linked members reach each approved
member's own bot. On Telegram, members who have not linked only trigger a one-time intro note in
the group. Turn privacy mode off so the bot hears the whole group: in BotFather run `/setprivacy` and
choose **Disable**, or make the bot a group admin. With privacy mode on it only sees messages that
mention it. Telegram broadcast channels are not group chats; posts there never reach your bot.

Slack rooms added through a workspace, the Teams channels and group chats of a connected
organization, and the channels of a connected Discord server are team conversations, the only ones
with per-room settings. Open a conversation's **Settings** to decide how the bot behaves there:

- **Listening**: **Listen** to everything, or **Mentions only**. Either way, the bot answers when
  mentioned directly.
- **Room guidance**: plain-language rules for the room, such as "Engage when someone asks about
  invoices. Ignore small talk."
- **Automated senders**: for each bot or integration that posts in the room, choose **Ignore**,
  **Group updates** into a periodic digest, **Always act**, or **Treat like a person**.

In Teams, **Listen** needs an app that may read every message, which a team or chat owner approves
when adding it; otherwise the bot only sees mentions. Teams does not pass other bots' posts to it.

In Discord, the bot sees only the channels its permissions let it view, and answers only where it
may send messages. Mentioning the role Discord created with the bot's name counts as mentioning the
bot. Posts from other bots and from webhooks are automated senders. A reply notifies the people it
mentions, never a role or everyone.
