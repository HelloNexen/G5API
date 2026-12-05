import net from "net";
import {
  TeamSpeakQueryClient,
  TeamSpeakQueryError,
  buildCommand,
  parseRecords,
  tsEscape,
  tsUnescape
} from "../src/services/teamspeakquery.js";
import {
  canTalk,
  channelIssues,
  parseChannelList,
  phaseToCommsState,
  resolveChannel,
  suggestChannels
} from "../src/services/teamspeaklogic.js";

describe("TeamSpeak ServerQuery protocol", () => {
  it("escapes and unescapes values", () => {
    const raw = "Team A/B | coach\\1\n";
    expect(tsEscape(raw)).toBe("Team\\sA\\/B\\s\\p\\scoach\\\\1\\n");
    expect(tsUnescape(tsEscape(raw))).toBe(raw);
  });

  it("parses records, flags and escaped values", () => {
    expect(parseRecords("cid=1 channel_name=Team\\sA|cid=2 channel_name=B -flag")).toEqual([
      { cid: "1", channel_name: "Team A" },
      { cid: "2", channel_name: "B", "-flag": "" }
    ]);
  });

  it("builds commands without the missing values", () => {
    expect(buildCommand("channelfind", { pattern: "Team A", cid: undefined }, ["-x"])).toBe("channelfind pattern=Team\\sA -x");
  });
});

describe("TeamSpeak rules", () => {
  it("maps the match phases", () => {
    expect(phaseToCommsState("live")).toBe("live");
    expect(phaseToCommsState("technical_pause")).toBe("all_muted");
    expect(phaseToCommsState("tactical_timeout")).toBe("coach_only");
    expect(phaseToCommsState("halftime")).toBe("coach_only");
    expect(phaseToCommsState("overtime_break")).toBe("coach_only");
    expect(phaseToCommsState("none")).toBe("open");
  });

  it("gives the talk rights of each state", () => {
    expect([canTalk("live", "player"), canTalk("live", "coach")]).toEqual([true, false]);
    expect([canTalk("coach_only", "player"), canTalk("coach_only", "coach")]).toEqual([false, true]);
    expect([canTalk("all_muted", "player"), canTalk("all_muted", "coach")]).toEqual([false, false]);
    expect([canTalk("open", "player"), canTalk("open", "coach")]).toEqual([true, true]);
    for (const state of ["open", "live", "coach_only", "all_muted"]) expect(canTalk(state, "stream")).toBe(true);
  });
});

describe("TeamSpeak channels", () => {
  const channels = parseChannelList([
    { cid: "1", pid: "0", channel_name: "Lobby", total_clients: "2" },
    { cid: "2", pid: "0", channel_name: "Equipe A", total_clients: "0" },
    { cid: "3", pid: "2", channel_name: "Vocal", total_clients: "5" },
    { cid: "4", pid: "0", channel_name: "Equipe B", total_clients: "0" },
    { cid: "5", pid: "4", channel_name: "Vocal", total_clients: "0" }
  ]);

  it("builds the channel paths", () => {
    expect(channels.find((c) => c.cid === 5).path).toBe("Equipe B/Vocal");
  });

  it("checks the settings of a team's channel: 7 clients at most, Opus Voice quality 10", () => {
    const [good, unlimited, music] = parseChannelList([
      { cid: "1", channel_name: "A", channel_maxclients: "7", channel_codec: "4", channel_codec_quality: "10" },
      { cid: "2", channel_name: "B", channel_maxclients: "-1", channel_codec: "4", channel_codec_quality: "6" },
      { cid: "3", channel_name: "C", channel_maxclients: "7", channel_codec: "5", channel_codec_quality: "10" }
    ]);
    expect(unlimited.max_clients).toBeNull();
    expect(channelIssues(good)).toEqual([]);
    expect(channelIssues(unlimited)).toEqual(["max_clients", "codec_quality"]);
    expect(channelIssues(music)).toEqual(["codec"]);
  });

  it("resolves a channel by name, case-insensitively, or by path when the name is shared", () => {
    expect(resolveChannel(channels, "Equipe A").cid).toBe(2);
    expect(resolveChannel(channels, " equipe a ").cid).toBe(2);
    expect(resolveChannel(channels, "Vocal")).toBeNull();
    expect(resolveChannel(channels, "Equipe B/Vocal").cid).toBe(5);
    expect(resolveChannel(channels, "Nope")).toBeNull();
  });

  it("suggests the closest channels", () => {
    expect(suggestChannels(channels, "Equipe", 2).map((c) => c.cid)).toEqual([2, 4]);
    expect(suggestChannels(channels, "Lobyy", 1)[0].cid).toBe(1);
  });
});

describe("TeamSpeak query client", () => {
  let server;
  let port;
  let flooded = false;
  const received = [];

  beforeAll(
    () =>
      new Promise((resolve) => {
        server = net.createServer((socket) => {
          socket.write("TS3\n\rWelcome to the TeamSpeak 3 ServerQuery interface.\n\r");
          let buffer = "";
          socket.on("data", (chunk) => {
            buffer += chunk.toString();
            let index;
            while ((index = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, index);
              buffer = buffer.slice(index + 1);
              received.push(line);
              if (line.startsWith("channellist")) {
                socket.write("cid=1 pid=0 channel_name=Equipe\\sA total_clients=3\n\rerror id=0 msg=ok\n\r");
              } else if (line.startsWith("channelfind")) {
                socket.write("error id=768 msg=invalid\\schannelID\n\r");
              } else if (line === "floodme" && !flooded) {
                flooded = true;
                socket.write("error id=524 msg=client\\sis\\sflooding extra_msg=please\\swait\\s1\\sseconds\n\r");
              } else if (line === "hang") {
                // No answer.
              } else if (line.startsWith("quit")) {
                socket.end();
              } else {
                socket.write("error id=0 msg=ok\n\r");
              }
            }
          });
        });
        server.listen(0, "127.0.0.1", () => {
          port = server.address().port;
          resolve();
        });
      })
  );

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it("sends commands in order and reads their answers and errors", async () => {
    const client = new TeamSpeakQueryClient("127.0.0.1", port);
    await client.connect();
    const [login, channels, find] = await Promise.allSettled([
      client.execute(buildCommand("login", { client_login_name: "serveradmin", client_login_password: "p w" })),
      client.execute("channellist"),
      client.execute(buildCommand("channelfind", { pattern: "x" }))
    ]);
    client.close();
    expect(login.status).toBe("fulfilled");
    expect(channels.value).toEqual([{ cid: "1", pid: "0", channel_name: "Equipe A", total_clients: "3" }]);
    expect(find.reason).toBeInstanceOf(TeamSpeakQueryError);
    expect(find.reason.id).toBe(768);
    expect(received[0]).toBe("login client_login_name=serveradmin client_login_password=p\\sw");
  });

  it("sends a command refused for flooding again after the wait", async () => {
    const client = new TeamSpeakQueryClient("127.0.0.1", port);
    await client.connect();
    const started = Date.now();
    await expect(client.execute("floodme")).resolves.toEqual([]);
    client.close();
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    expect(received.filter((line) => line === "floodme")).toHaveLength(2);
  });

  it("spaces the commands out to stay under the flood limit", async () => {
    const client = new TeamSpeakQueryClient("127.0.0.1", port, 8000, 2, 300);
    await client.connect();
    const started = Date.now();
    await Promise.all([client.execute("a"), client.execute("b"), client.execute("c")]);
    client.close();
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
  });

  it("gives up on a command the server does not answer", async () => {
    const client = new TeamSpeakQueryClient("127.0.0.1", port, 300);
    await client.connect();
    await expect(client.execute("hang")).rejects.toThrow(/did not answer hang in time/);
    expect(client.isOpen).toBe(false);
  });

  it("explains a connection refused before the greeting (flood ban)", async () => {
    const banned = net.createServer((socket) => {
      socket.end("TS3\n\rerror id=3329 msg=connection\\sfailed,\\syou\\sare\\sbanned extra_msg=you\\smay\\sretry\\sin\\s600\\sseconds\n\r");
    });
    await new Promise((resolve) => banned.listen(0, "127.0.0.1", resolve));
    const client = new TeamSpeakQueryClient("127.0.0.1", banned.address().port);
    await expect(client.connect()).rejects.toThrow(/you are banned.*query_ip_allowlist/);
    await new Promise((resolve) => banned.close(resolve));
  });
});
