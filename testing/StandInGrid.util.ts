import * as dgram from 'dgram';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { Packet } from '../lib/classes/Packet';
import type { MessageBase } from '../lib/classes/MessageBase';
import { UUID } from '../lib/classes/UUID';
import { Vector3 } from '../lib/classes/Vector3';
import { Long } from '../lib/classes/LongUtil';
import { Message } from '../lib/enums/Message';
import { PacketFlags } from '../lib/enums/PacketFlags';
import { PCode } from '../lib/enums/PCode';
import { LayerType } from '../lib/enums/LayerType';
import * as Messages from '../lib/classes/MessageClasses';

/**
 * A small grid for tests, on this machine: simulators that a Bot can log in to, with
 * terrain and objects, that enable their neighbours and hand the bot over at a border.
 * They say only what the bot needs to hear, and keep what it sent for the test to look at.
 */

const text = (s: string): Buffer => Buffer.from(s + '\0', 'utf-8');
const TEXTURE = '89556747-24cb-43ed-920b-47caed15465f';

export interface StandInObject
{
    id: number;
    uuid: string;
    position: [number, number, number];
    scale?: [number, number, number];
    rotation?: [number, number, number];
    pcode?: PCode;
    parent?: number;
    state?: number;
    nameValue?: string;
    text?: string;
    colour?: [number, number, number, number];
}

/** Packs bits the way BitPack unpacks them. */
class BitWriter
{
    private readonly bits: number[] = [];

    public int(value: number, count: number): void
    {
        for (let done = 0; done < count; done += 8)
        {
            const n = Math.min(8, count - done);
            for (let bit = n - 1; bit >= 0; bit--)
            {
                this.bits.push((value >>> (done + bit)) & 1);
            }
        }
    }

    public float(value: number): void
    {
        const buf = Buffer.alloc(4);
        buf.writeFloatLE(value, 0);
        for (const byte of buf)
        {
            this.int(byte, 8);
        }
    }

    public done(): Buffer
    {
        const out = Buffer.alloc(Math.ceil(this.bits.length / 8) + 4);
        this.bits.forEach((bit, i) =>
        {
            out[i >> 3] |= bit << (7 - (i & 7));
        });
        return out;
    }
}

export class StandInSim
{
    public readonly regionID = UUID.random();
    public readonly objects = new Map<number, StandInObject>();
    /** Names of the messages the bot sent here, in order. */
    public readonly heard: MessageBase[] = [];
    /** Capabilities the bot called: name and body. */
    public readonly calls: { cap: string, body: string }[] = [];
    public height = (_x: number, _y: number): number => 25;
    public seedRequests = 0;
    /** Neighbours are enabled when our agent arrives. */
    public neighbours: StandInSim[] = [];
    public ignoreCircuits = false;
    /** The agent is here, not in a neighbour. */
    public root = false;
    /** Has answered its handshake. */
    public child = false;
    public avatarID = 0;
    /** Our agent has come over a border, and its handshake isn't answered. */
    private taking = false;

    private readonly socket = dgram.createSocket('udp4');
    private client?: { address: string, port: number };
    private sequence = 1;
    private events: string[] = [];
    private eventID = 1;
    private waiting?: http.ServerResponse;
    private nextID = 1000;
    private readonly seen = new Set<number>();

    public constructor(private readonly grid: StandInGrid, public readonly name: string, public readonly gridX: number, public readonly gridY: number)
    {
        this.socket.on('message', (data, from) =>
        {
            this.receive(data, from);
        });
    }

    public get port(): number
    {
        return this.socket.address().port;
    }

    public get handle(): Long
    {
        return new Long(this.gridY * 256, this.gridX * 256);
    }

    public get seed(): string
    {
        return `${this.grid.url}/${this.name}/seed`;
    }

    public async listen(): Promise<void>
    {
        return new Promise((resolve) =>
        {
            this.socket.bind(0, '127.0.0.1', resolve);
        });
    }

    public close(): void
    {
        this.waiting?.end();
        this.socket.close();
    }

    public count(message: Message): number
    {
        return this.heard.filter((m) => m.id === message).length;
    }

    public send(message: MessageBase, flags: PacketFlags = PacketFlags.Reliable): void
    {
        if (this.client === undefined)
        {
            return;
        }
        const packet = new Packet();
        packet.message = message;
        packet.packetFlags = flags;
        packet.sequenceNumber = this.sequence++;
        const out = packet.writeToBuffer(Buffer.alloc(packet.getSize()), 0);
        this.socket.send(out, this.client.port, this.client.address);
    }

    /** Puts an event (its body as LLSD XML) in the event queue. */
    public queue(name: string, body: string): void
    {
        this.events.push(`<map><key>message</key><string>${name}</string><key>body</key>${body.replace(/>\s+</g, '><')}</map>`);
        this.flushEvents();
    }

    public add(object: StandInObject): StandInObject
    {
        this.objects.set(object.id, object);
        if (this.child)
        {
            this.sendObjects([object]);
        }
        return object;
    }

    public kill(id: number): void
    {
        this.forget(id);
        const msg = new Messages.KillObjectMessage();
        msg.ObjectData = [{ ID: id }];
        this.send(msg);
    }

    /** What is attached to it goes with it, without a kill of its own. */
    private forget(id: number): void
    {
        this.objects.delete(id);
        for (const [child, { parent }] of [...this.objects])
        {
            if (parent === id)
            {
                this.forget(child);
            }
        }
    }

    /** Our avatar appears here, under a new local ID. */
    public placeAvatar(position: [number, number, number]): void
    {
        this.root = true;
        this.avatarID = this.nextID++;
        this.add({
            id: this.avatarID, uuid: this.grid.agentID.toString(), position, pcode: PCode.Avatar, scale: [0.45, 0.6, 1.9],
            nameValue: 'FirstName STRING RW SV Stand\nLastName STRING RW SV In'
        });
    }

    /** Hands our agent to a neighbour, as at a border. */
    public handOver(to: StandInSim, position: [number, number, number]): void
    {
        to.arrivesAt = position;
        const real = (v: number[]): string => `<array>${v.map((n) => `<real>${n}</real>`).join('')}</array>`;
        this.root = false;
        this.queue('CrossedRegion', `<map>
            <key>AgentData</key><array><map><key>AgentID</key><uuid>${this.grid.agentID.toString()}</uuid><key>SessionID</key><uuid>${this.grid.sessionID.toString()}</uuid></map></array>
            <key>RegionData</key><array><map>
                <key>SimIP</key><binary encoding="base64">${Buffer.from([127, 0, 0, 1]).toString('base64')}</binary><key>SimPort</key><integer>${to.port}</integer>
                <key>RegionHandle</key><binary encoding="base64">${to.handleBytes()}</binary><key>SeedCapability</key><string>${to.seed}</string></map></array>
            <key>Info</key><array><map><key>Position</key>${real(position)}<key>LookAt</key>${real([1, 0, 0])}</map></array></map>`);
    }

    /** Sends our agent there by a teleport. */
    public teleport(to: StandInSim, position: [number, number, number]): void
    {
        to.arrivesAt = position;
        this.root = false;
        this.queue('TeleportFinish', `<map><key>Info</key><array><map><key>AgentID</key><uuid>${this.grid.agentID.toString()}</uuid>
            <key>LocationID</key><binary encoding="base64">AAAABA==</binary><key>SimIP</key><binary encoding="base64">${Buffer.from([127, 0, 0, 1]).toString('base64')}</binary>
            <key>SimPort</key><integer>${to.port}</integer><key>RegionHandle</key><binary encoding="base64">${to.handleBytes()}</binary>
            <key>SeedCapability</key><string>${to.seed}</string><key>SimAccess</key><integer>13</integer><key>TeleportFlags</key><binary encoding="base64">AAAAEA==</binary></map></array></map>`);
    }

    public enable(neighbour: StandInSim): void
    {
        this.queue('EnableSimulator', `<map><key>SimulatorInfo</key><array><map><key>Handle</key><binary encoding="base64">${neighbour.handleBytes()}</binary>
            <key>IP</key><binary encoding="base64">${Buffer.from([127, 0, 0, 1]).toString('base64')}</binary><key>Port</key><integer>${neighbour.port}</integer></map></array></map>`);
        this.queue('EstablishAgentCommunication', `<map><key>agent-id</key><uuid>${this.grid.agentID.toString()}</uuid>
            <key>sim-ip-and-port</key><string>127.0.0.1:${neighbour.port}</string><key>seed-capability</key><string>${neighbour.seed}</string></map>`);
    }

    public disable(): void
    {
        this.child = false;
        this.send(new Messages.DisableSimulatorMessage());
    }

    public chat(message: string, position: [number, number, number]): void
    {
        const msg = new Messages.ChatFromSimulatorMessage();
        msg.ChatData = {
            FromName: text('Somebody'), SourceID: UUID.random(), OwnerID: UUID.zero(), SourceType: 1, ChatType: 1, Audible: 1,
            Position: new Vector3(position), Message: text(message)
        };
        this.send(msg);
    }

    /** Where our agent arrives: set by the simulator it comes from. */
    public arrivesAt: [number, number, number] = [128, 128, 26];

    public request(cap: string, body: string, response: http.ServerResponse): void
    {
        const reply = (xml: string, status = 200): void =>
        {
            response.writeHead(status, { 'Content-Type': 'application/llsd+xml' });
            response.end(xml);
        };
        if (cap === 'seed')
        {
            this.seedRequests++;
            const caps = ['EventQueueGet', ...this.grid.caps].map((c) => `<key>${c}</key><string>${this.grid.url}/${this.name}/${c}</string>`).join('');
            reply(`<llsd><map>${caps}</map></llsd>`);
            return;
        }
        this.calls.push({ cap, body });
        if (cap === 'EventQueueGet')
        {
            if (/<key>done<\/key><boolean>(true|1)/.test(body))
            {
                reply('<llsd><undef /></llsd>');
                return;
            }
            this.waiting?.end();
            this.waiting = response;
            this.flushEvents();
            return;
        }
        const answer = this.grid.answers.get(cap);
        reply(answer?.(body, this) ?? '', answer === undefined ? 404 : 200);
    }

    public sendObjects(objects: StandInObject[]): void
    {
        for (const object of objects)
        {
            const msg = new Messages.ObjectUpdateMessage();
            msg.RegionData = { RegionHandle: this.handle, TimeDilation: 65535 };
            const avatar = object.pcode === PCode.Avatar;
            const data = Buffer.alloc(avatar ? 76 : 60);
            const at = avatar ? 16 : 0;
            object.position.forEach((v, i) => data.writeFloatLE(v, at + i * 4));
            (object.rotation ?? [0, 0, 0]).forEach((v, i) => data.writeFloatLE(v, at + 36 + i * 4));
            msg.ObjectData = [{
                ID: object.id, State: object.state ?? 0, FullID: new UUID(object.uuid), CRC: 1, PCode: object.pcode ?? PCode.Prim, Material: 3, ClickAction: 0,
                Scale: new Vector3(object.scale ?? [1, 1, 1]), ObjectData: data, ParentID: object.parent ?? 0, UpdateFlags: 0,
                PathCurve: 16, ProfileCurve: 1, PathBegin: 0, PathEnd: 0, PathScaleX: 100, PathScaleY: 100, PathShearX: 0, PathShearY: 0,
                PathTwist: 0, PathTwistBegin: 0, PathRadiusOffset: 0, PathTaperX: 0, PathTaperY: 0, PathRevolutions: 0, PathSkew: 0,
                ProfileBegin: 0, ProfileEnd: 0, ProfileHollow: 0, TextureEntry: avatar ? Buffer.alloc(0) : StandInSim.textureEntry(object.colour ?? [1, 1, 1, 1]),
                TextureAnim: Buffer.alloc(0), NameValue: text(object.nameValue ?? ''), Data: Buffer.alloc(0), Text: text(object.text ?? ''),
                TextColor: Buffer.from([0, 0, 0, 0]), MediaURL: Buffer.from([0]), PSBlock: Buffer.alloc(0), ExtraParams: Buffer.from([0]),
                Sound: UUID.zero(), OwnerID: UUID.zero(), Gain: 0, Flags: 0, Radius: 0, JointType: 0, JointPivot: Vector3.getZero(), JointAxisOrAnchor: Vector3.getZero()
            }];
            this.send(msg);
        }
    }

    /** The ground, each 16 m patch flat at its height. */
    public sendTerrain(): void
    {
        for (let y = 0; y < 16; y++)
        {
            const bits = new BitWriter();
            bits.int(264, 16);
            bits.int(16, 8);
            bits.int(LayerType.Land, 8);
            for (let x = 0; x < 16; x++)
            {
                bits.int(0x88, 8);
                bits.float(this.height(x * 16 + 8, y * 16 + 8) - 0.5);
                bits.int(1, 16);
                bits.int((x << 5) | y, 10);
                bits.int(1, 1);
                bits.int(0, 1);
            }
            bits.int(97, 8);
            const msg = new Messages.LayerDataMessage();
            msg.LayerID = { Type: LayerType.Land };
            msg.LayerData = { Data: bits.done() };
            this.send(msg);
        }
    }

    private static textureEntry(colour: [number, number, number, number]): Buffer
    {
        const one = Buffer.alloc(4);
        one.writeFloatLE(1, 0);
        const zero = Buffer.from([0]);
        const short = Buffer.from([0, 0, 0]);
        // (The colour is stored inverted.)
        return Buffer.concat([
            new UUID(TEXTURE).getBuffer(), zero, Buffer.from(colour.map((c) => 255 - Math.round(c * 255))), zero, one, zero, one, zero,
            short, short, short, Buffer.from([0, 0]), Buffer.from([0, 0]), Buffer.from([0, 0]), UUID.zero().getBuffer()
        ]);
    }

    private handleBytes(): string
    {
        const buf = Buffer.alloc(8);
        buf.writeUInt32BE(this.gridX * 256, 0);
        buf.writeUInt32BE(this.gridY * 256, 4);
        return buf.toString('base64');
    }

    private flushEvents(): void
    {
        if (this.waiting === undefined || this.events.length === 0)
        {
            return;
        }
        const { waiting, events } = this;
        this.waiting = undefined;
        this.events = [];
        waiting.writeHead(200, { 'Content-Type': 'application/llsd+xml' });
        waiting.end(`<llsd><map><key>events</key><array>${events.join('')}</array><key>id</key><integer>${this.eventID++}</integer></map></llsd>`);
    }

    private receive(data: Buffer, from: { address: string, port: number }): void
    {
        const packet = new Packet();
        const acks: number[] = [];
        packet.readFromBuffer(data, 0, () => undefined, (sequence) => acks.push(sequence));
        const { message } = packet;
        if (this.ignoreCircuits)
        {
            return;
        }
        if (message.id === Message.UseCircuitCode && (this.client?.port !== from.port))
        {
            this.client = from;
            this.child = false;
            this.seen.clear();
        }
        if (acks.length > 0)
        {
            const ack = new Messages.PacketAckMessage();
            ack.Packets = acks.map((ID) => ({ ID }));
            this.send(ack, 0 as PacketFlags);
        }
        if (this.seen.has(packet.sequenceNumber))
        {
            return;
        }
        this.seen.add(packet.sequenceNumber);
        this.heard.push(message);
        this.answer(message);
    }

    private shakeHands(): void
    {
        const zero = UUID.zero();
        const msg = new Messages.RegionHandshakeMessage();
        const detail = new UUID(TEXTURE);
        msg.RegionInfo = {
            RegionFlags: 0, SimAccess: 13, SimName: text(this.name), SimOwner: zero, IsEstateManager: false, WaterHeight: 20, BillableFactor: 1, CacheID: this.regionID,
            TerrainBase0: zero, TerrainBase1: zero, TerrainBase2: zero, TerrainBase3: zero,
            TerrainDetail0: detail, TerrainDetail1: detail, TerrainDetail2: detail, TerrainDetail3: detail,
            TerrainStartHeight00: 10, TerrainStartHeight01: 10, TerrainStartHeight10: 10, TerrainStartHeight11: 10,
            TerrainHeightRange00: 60, TerrainHeightRange01: 60, TerrainHeightRange10: 60, TerrainHeightRange11: 60
        };
        msg.RegionInfo2 = { RegionID: this.regionID };
        msg.RegionInfo3 = { CPUClassID: 0, CPURatio: 1, ColoName: text(''), ProductSKU: text(''), ProductName: text('') };
        msg.RegionInfo4 = [];
        this.send(msg);
    }

    private answer(message: MessageBase): void
    {
        const { agentID, sessionID } = this.grid;
        const AgentData = { AgentID: agentID, SessionID: sessionID };
        const zero = UUID.zero();
        switch (message.id)
        {
            case Message.UseCircuitCode:
            {
                this.shakeHands();
                break;
            }
            case Message.RegionHandshakeReply:
                this.child = true;
                if (this.taking)
                {
                    this.taking = false;
                    this.placeAvatar(this.arrivesAt);
                }
                this.sendTerrain();
                this.sendObjects([...this.objects.values()]);
                break;
            case Message.CompleteAgentMovement:
            {
                const msg = new Messages.AgentMovementCompleteMessage();
                msg.AgentData = AgentData;
                msg.Data = { Position: new Vector3(this.arrivesAt), LookAt: new Vector3([1, 0, 0]), RegionHandle: this.handle, Timestamp: 0 };
                msg.SimData = { ChannelVersion: text('Stand-in') };
                this.send(msg);
                if (this.child)
                {
                    // Over a border: another handshake, and nothing of our avatar until it is answered.
                    this.taking = true;
                    this.shakeHands();
                }
                else
                {
                    this.placeAvatar(this.arrivesAt);
                }
                for (const neighbour of this.neighbours)
                {
                    this.enable(neighbour);
                }
                break;
            }
            case Message.RequestRegionInfo:
            {
                const msg = new Messages.RegionInfoMessage();
                msg.AgentData = AgentData;
                msg.RegionInfo = {
                    SimName: text(this.name), EstateID: 1, ParentEstateID: 1, RegionFlags: 0, SimAccess: 13, MaxAgents: 40, BillableFactor: 1, ObjectBonusFactor: 1,
                    WaterHeight: 20, TerrainRaiseLimit: 100, TerrainLowerLimit: -100, PricePerMeter: 1, RedirectGridX: 0, RedirectGridY: 0, UseEstateSun: true, SunHour: 6
                };
                msg.RegionInfo2 = { ProductSKU: text(''), ProductName: text(''), MaxAgents32: 40, HardMaxAgents: 40, HardMaxObjects: 15000 };
                msg.RegionInfo3 = [];
                msg.RegionInfo5 = [];
                this.send(msg);
                break;
            }
            case Message.MapNameRequest:
            {
                const msg = new Messages.MapBlockReplyMessage();
                msg.AgentData = { AgentID: agentID, Flags: 0 };
                msg.Data = [{ X: this.gridX, Y: this.gridY, Name: text(this.name), Access: 13, RegionFlags: 0, WaterHeight: 20, Agents: 1, MapImageID: zero }];
                this.send(msg);
                break;
            }
            case Message.AgentWearablesRequest:
            {
                const msg = new Messages.AgentWearablesUpdateMessage();
                msg.AgentData = { ...AgentData, SerialNum: 1 };
                msg.WearableData = [];
                this.send(msg);
                break;
            }
            case Message.StartPingCheck:
            {
                const msg = new Messages.CompletePingCheckMessage();
                msg.PingID = { PingID: (message as Messages.StartPingCheckMessage).PingID.PingID };
                this.send(msg, 0 as PacketFlags);
                break;
            }
            case Message.LogoutRequest:
            {
                const msg = new Messages.LogoutReplyMessage();
                msg.AgentData = AgentData;
                msg.InventoryData = [];
                this.send(msg);
                break;
            }
            default:
                break;
        }
    }
}

export class StandInGrid
{
    public readonly agentID = UUID.random();
    public readonly sessionID = UUID.random();
    public readonly sims: StandInSim[] = [];
    /** Capabilities besides the event queue, and what they answer. */
    public caps: string[] = ['ExtEnvironment'];
    public readonly answers = new Map<string, (body: string, sim: StandInSim) => string>([
        ['ExtEnvironment', (): string => '<llsd><map><key>success</key><boolean>1</boolean><key>environment</key><map /></map></llsd>']
    ]);
    private readonly server = http.createServer((request, response) =>
    {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () =>
        {
            const [, first, cap] = (request.url ?? '').split('?')[0].split('/');
            const body = Buffer.concat(chunks).toString('utf-8');
            if (first === 'login')
            {
                response.writeHead(200, { 'Content-Type': 'text/xml' });
                response.end(this.login());
                return;
            }
            const sim = this.sims.find((s) => s.name === first);
            if (sim === undefined)
            {
                response.writeHead(404);
                response.end();
                return;
            }
            sim.request(cap, body, response);
        });
    });

    public get url(): string
    {
        return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    }

    public async start(port = 0): Promise<void>
    {
        return new Promise((resolve) =>
        {
            this.server.listen(port, '127.0.0.1', resolve);
        });
    }

    /** A region; the bot logs in to the first. */
    public async addSim(name: string, gridX: number, gridY: number): Promise<StandInSim>
    {
        const sim = new StandInSim(this, name, gridX, gridY);
        await sim.listen();
        this.sims.push(sim);
        return sim;
    }

    public close(): void
    {
        for (const sim of this.sims)
        {
            sim.close();
        }
        this.server.close();
        this.server.closeAllConnections();
    }

    private login(): string
    {
        const [sim] = this.sims;
        const root = UUID.random().toString();
        const s = (name: string, value: string): string => `<member><name>${name}</name><value><string>${value}</string></value></member>`;
        const i = (name: string, value: number): string => `<member><name>${name}</name><value><i4>${value}</i4></value></member>`;
        const folder = `<member><name>inventory-root</name><value><array><data><value><struct>${s('folder_id', root)}</struct></value></data></array></value></member>`;
        return `<?xml version="1.0"?><methodResponse><params><param><value><struct>${s('login', 'true')}${s('agent_id', this.agentID.toString())}${s('session_id', this.sessionID.toString())}
            ${s('secure_session_id', UUID.random().toString())}${i('circuit_code', 12345)}${s('sim_ip', '127.0.0.1')}${i('sim_port', sim.port)}
            ${i('region_x', sim.gridX * 256)}${i('region_y', sim.gridY * 256)}${s('look_at', '[r1,r0,r0]')}${s('first_name', 'Stand')}${s('last_name', 'In')}
            ${folder}${s('seed_capability', sim.seed)}</struct></value></param></params></methodResponse>`;
    }
}
