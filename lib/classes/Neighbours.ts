import type * as Long from 'long';
import type { Subscription } from 'rxjs';
import type { Bot } from '../Bot';
import { Message } from '../enums/Message';
import { PacketFlags } from '../enums/PacketFlags';
import type { AgentCommunicationEvent, SimulatorEnabledEvent } from '../events/NeighbourEvents';
import { NeighbourRegionEvent } from '../events/NeighbourEvents';
import { ClientCommands } from './ClientCommands';
import type { RegionHandshakeMessage } from './messages/RegionHandshake';
import type { RegionHandshakeReplyMessage } from './messages/RegionHandshakeReply';
import { Region } from './Region';

/** A neighbour that has sent nothing for this long is gone (the viewer gives a circuit 100 s). */
const SILENT_MS = 100000;
const CHECK_MS = 5000;
/** While off, the region the bot left goes on sending for this long, in case it goes straight back. */
const LEFT_MS = 10 * 60000;
/** What a region that isn't shown may send from then on (bits per second). */
const HUSHED_BPS = 8000;
/** While off, a region near the bot that couldn't be reached is tried again this long after the last try. */
const RETRY_MS = 120000;
/** The size of a region (m). */
const REGION_M = 256;
/** While off, the bot connects to a region when it first comes this near to it (m). */
const NEAR_M = 64;
/** How often that is looked at (ms). */
const NEAR_CHECK_MS = 1000;
/** Neighbours whose corner is further than this from the bot's region are left after a move (m). */
const REACH_M = 768;

/** A simulator around the bot's, as it was told to us, and the connection to it if there is one. */
interface Neighbour
{
    handle: Long;
    ip: string;
    port: number;
    seedCapability?: string;
    region?: Region;
    /** The region has shaken hands (rejects when it couldn't be reached), and is answered if it is to be shown. */
    ready?: Promise<void>;
    /** Not answered yet: until then its simulator sends nothing of what is there. */
    handshake?: RegionHandshakeMessage;
    announced: boolean;
    /** The bot left it then, and it still sends though it isn't shown. */
    leftAt?: number;
    /** Asked to send next to nothing (HUSHED_BPS). */
    hushed?: boolean;
    disableSubscription?: Subscription;
    received: number;
    heardAt: number;
    /** When it last couldn't be reached. */
    failedAt: number;
}

/**
 * The regions around the bot's (BotOptionFlags.Neighbours). The simulator says which there
 * are; with `setOn(true)` the bot connects to them as the viewer does (a child agent), and
 * each has its own Region, with its circuit, objects, terrain and commands. While off it is
 * connected to those it has come near the border of all the same, without telling of them and
 * without answering their handshake: a simulator lets the bot over a border only when the next
 * one knows it. Such a connection isn't closed while the region is around, as its simulator may
 * not take the bot back: one that was shown before is asked to send next to nothing. When the bot
 * crosses a border, the region it goes to is taken from here and the one it leaves is added.
 */
export class Neighbours
{
    private readonly known = new Map<string, Neighbour>();
    /** Those we have closed a connection to. */
    private readonly closed = new Set<string>();
    private readonly subscriptions: Subscription[];
    private readonly timer: NodeJS.Timeout;
    private readonly nearTimer: NodeJS.Timeout;
    private on = false;

    public constructor(private readonly bot: Bot)
    {
        const events = bot.clientEvents;
        this.subscriptions = [
            events.onSimulatorEnabled.subscribe((event) =>
            {
                this.enabled(event);
            }),
            events.onAgentCommunication.subscribe((event) =>
            {
                this.established(event);
            })
        ];
        this.timer = setInterval(() =>
        {
            this.dropSilent();
        }, CHECK_MS);
        this.timer.unref();
        this.nearTimer = setInterval(() =>
        {
            this.quieten();
        }, NEAR_CHECK_MS);
        this.nearTimer.unref();
    }

    /** Connected neighbours, whose handshake is complete. */
    public get regions(): Region[]
    {
        const regions: Region[] = [];
        for (const neighbour of this.known.values())
        {
            if (neighbour.region !== undefined && neighbour.announced)
            {
                regions.push(neighbour.region);
            }
        }
        return regions;
    }

    /** Regions that we are connected to without telling of them, while off. */
    public get quiet(): Region[]
    {
        const regions: Region[] = [];
        for (const { region, announced, handshake, leftAt, hushed } of this.known.values())
        {
            if (region !== undefined && !announced && (handshake !== undefined || leftAt !== undefined || hushed))
            {
                regions.push(region);
            }
        }
        return regions;
    }

    public get isOn(): boolean
    {
        return this.on;
    }

    /** Connect to the regions around the bot's and tell of them, or no longer. Those we are told of while off are remembered. */
    public setOn(on: boolean): void
    {
        if (this.on === on)
        {
            return;
        }
        this.on = on;
        for (const neighbour of this.known.values())
        {
            if (!on && neighbour.announced && neighbour.region !== undefined)
            {
                this.announce(neighbour, neighbour.region, false);
                this.hush(neighbour, neighbour.region);
            }
            this.settle(neighbour);
        }
    }

    /**
     * The region of a simulator the bot goes to, connected if it can be, and no longer a
     * neighbour. Undefined when we have no connection to it.
     */
    public async take(ip: string, port: number): Promise<Region | undefined>
    {
        const neighbour = this.find(ip, port);
        if (neighbour === undefined)
        {
            return undefined;
        }
        const key = neighbour.handle.toString();
        try
        {
            await neighbour.ready;
        }
        catch (_e: unknown)
        {
            // Not connected: below.
        }
        const region = neighbour.region as Region | undefined;
        if (this.known.get(key) !== neighbour)
        {
            return undefined;
        }
        if (region !== undefined)
        {
            try
            {
                await this.answer(neighbour, region, true);
            }
            catch (_e: unknown)
            {
                // Left meanwhile: below.
            }
            if (this.known.get(key) !== neighbour || neighbour.region !== region)
            {
                return undefined;
            }
        }
        this.known.delete(key);
        neighbour.disableSubscription?.unsubscribe();
        return region;
    }

    /** The bot has left this region, over a border or by a teleport: it is a neighbour from now on, or is closed. */
    public adopt(region: Region): void
    {
        const { ipAddress: ip, port } = region.circuit;
        const neighbour: Neighbour = {
            handle: region.regionHandle, ip, port, region, ready: Promise.resolve(), announced: true, received: 0, heardAt: Date.now(), failedAt: 0
        };
        this.known.set(region.regionHandle.toString(), neighbour);
        this.watch(neighbour, region);
        if (!this.inReach(neighbour))
        {
            this.disconnect(neighbour);
        }
        else if (!this.on)
        {
            // The connection stays, for the way back.
            this.announce(neighbour, region, false);
            neighbour.leftAt = Date.now();
        }
    }

    /** After the bot has moved to another region: leaves the neighbours that aren't near it. */
    public leaveFar(): void
    {
        for (const [key, neighbour] of this.known)
        {
            if (!this.inReach(neighbour))
            {
                this.disconnect(neighbour);
                this.known.delete(key);
            }
            else
            {
                this.settle(neighbour);
            }
        }
    }

    public shutdown(): void
    {
        clearInterval(this.timer);
        clearInterval(this.nearTimer);
        for (const subscription of this.subscriptions)
        {
            subscription.unsubscribe();
        }
        for (const neighbour of this.known.values())
        {
            this.disconnect(neighbour);
        }
        this.known.clear();
    }

    private find(ip: string, port: number): Neighbour | undefined
    {
        for (const neighbour of this.known.values())
        {
            if (neighbour.ip === ip && neighbour.port === port)
            {
                return neighbour;
            }
        }
        return undefined;
    }

    /** Connects to it if it should be: all of them while on, else only those near the bot. */
    private settle(neighbour: Neighbour): void
    {
        if (this.on || (neighbour.region === undefined && this.distance(neighbour) <= NEAR_M && Date.now() - neighbour.failedAt > RETRY_MS))
        {
            this.connect(neighbour);
        }
    }

    /** It isn't shown any more, but the connection stays. */
    private hush(neighbour: Neighbour, region: Region): void
    {
        neighbour.leftAt = undefined;
        neighbour.hushed = true;
        this.throttle(region, HUSHED_BPS);
    }

    private throttle(region: Region, bandwidth: number): void
    {
        region.clientCommands.network.setBandwidth(bandwidth, this.bot.bandwidthShares).catch((e: unknown) =>
        {
            console.error('AgentThrottle not acknowledged by a neighbouring region', e);
        });
    }

    /** How far the bot is from a region (m, along the axis where it is further). */
    private distance(neighbour: Neighbour): number
    {
        const region = this.bot.currentRegion;
        const here = region.regionHandle as Long | undefined;
        if (here === undefined)
        {
            return Infinity;
        }
        const { x, y } = this.place(region);
        const west = neighbour.handle.getHighBitsUnsigned() - here.getHighBitsUnsigned();
        const south = neighbour.handle.getLowBitsUnsigned() - here.getLowBitsUnsigned();
        return Math.max(west - x, x - west - REGION_M, south - y, y - south - REGION_M, 0);
    }

    /** Where the bot is in its region: its avatar, or what it sits on; its camera until those are here. */
    private place(region: Region): { x: number, y: number }
    {
        try
        {
            let object = region.objects.getObjectByLocalID(region.objects.ownLocalID);
            for (let depth = 0; object.ParentID !== undefined && object.ParentID !== 0 && depth < 4; depth++)
            {
                object = region.objects.getObjectByLocalID(object.ParentID);
            }
            if (object.Position !== undefined)
            {
                return object.Position;
            }
        }
        catch (_e: unknown)
        {
            // Not here yet.
        }
        return this.bot.agent.cameraCenter;
    }

    private whereabouts(): string
    {
        const here = this.bot.currentRegion.regionHandle as Long | undefined;
        return here === undefined ? 'an unknown place' : `${here.getHighBitsUnsigned() / 256}, ${here.getLowBitsUnsigned() / 256}`;
    }

    private inReach(neighbour: Neighbour): boolean
    {
        const here = this.bot.currentRegion.regionHandle as Long | undefined;
        if (here === undefined)
        {
            return true;
        }
        const x = neighbour.handle.getHighBitsUnsigned() - here.getHighBitsUnsigned();
        const y = neighbour.handle.getLowBitsUnsigned() - here.getLowBitsUnsigned();
        return Math.max(Math.abs(x), Math.abs(y)) <= REACH_M;
    }

    private enabled(event: SimulatorEnabledEvent): void
    {
        const current = this.bot.currentRegion.circuit;
        if (current.ipAddress === event.simIP && current.port === event.simPort)
        {
            return;
        }
        const key = event.regionHandle.toString();
        const before = this.known.get(key);
        if (before !== undefined)
        {
            if (before.region !== undefined && before.ip === event.simIP && before.port === event.simPort)
            {
                return;
            }
            // It has restarted on another simulator.
            this.disconnect(before);
        }
        const neighbour: Neighbour = {
            handle: event.regionHandle, ip: event.simIP, port: event.simPort, announced: false, received: 0, heardAt: 0, failedAt: 0
        };
        this.known.set(key, neighbour);
        this.settle(neighbour);
    }

    private established(event: AgentCommunicationEvent): void
    {
        const neighbour = this.find(event.simIP, event.simPort);
        if (neighbour === undefined || neighbour.seedCapability === event.seedCapability)
        {
            return;
        }
        neighbour.seedCapability = event.seedCapability;
        neighbour.region?.activateCaps(event.seedCapability);
    }

    private connect(neighbour: Neighbour): void
    {
        if (neighbour.region !== undefined)
        {
            if (this.on && !neighbour.announced)
            {
                // Connected while off, and not told of yet.
                const known = neighbour.region;
                this.await(neighbour, known, Promise.resolve(neighbour.ready).then(async() => this.answer(neighbour, known)));
            }
            return;
        }
        const region = this.bot.newRegion(neighbour.ip, neighbour.port);
        region.regionHandle = neighbour.handle;
        region.xCoordinate = neighbour.handle.getHighBitsUnsigned() / 256;
        region.yCoordinate = neighbour.handle.getLowBitsUnsigned() / 256;
        region.clientCommands = new ClientCommands(region, this.bot.agent, this.bot, this.bot.clientCommands);
        neighbour.region = region;
        neighbour.announced = false;
        neighbour.received = 0;
        neighbour.heardAt = Date.now();
        if (neighbour.seedCapability !== undefined)
        {
            region.activateCaps(neighbour.seedCapability);
        }
        this.await(neighbour, region, this.shakeHands(neighbour, region));
    }

    private await(neighbour: Neighbour, region: Region, ready: Promise<void>): void
    {
        neighbour.ready = ready;
        ready.catch((e: unknown) =>
        {
            if (neighbour.region === region)
            {
                const { received } = region.circuit.packetStats();
                console.error(`No connection to the region at ${region.xCoordinate}, ${region.yCoordinate} (we are at ${this.whereabouts()}): ` +
                    `${e instanceof Error ? e.message : String(e)}; ${received} packets came` +
                    (this.closed.has(neighbour.handle.toString()) ? '; we closed a connection to it before' : ''));
                // (Without a CloseCircuit: it hasn't taken us in.)
                this.disconnect(neighbour, false);
                neighbour.failedAt = Date.now();
            }
        });
    }

    private async shakeHands(neighbour: Neighbour, region: Region): Promise<void>
    {
        const { circuit } = region;
        circuit.init();
        this.watch(neighbour, region);
        const shaken = circuit.waitForMessage<RegionHandshakeMessage>(Message.RegionHandshake, 60000);
        this.bot.useCircuit(region);
        neighbour.handshake = await shaken;
        region.readHandshake(neighbour.handshake);
        if (this.on)
        {
            await this.answer(neighbour, region);
        }
    }

    /** Answers its handshake, if it hasn't been: its simulator starts sending. While on, tells that it is there. */
    private async answer(neighbour: Neighbour, region: Region, going = false): Promise<void>
    {
        if (neighbour.region !== region)
        {
            throw new Error('Left before the handshake was answered');
        }
        const { handshake } = neighbour;
        let reply: RegionHandshakeReplyMessage | undefined = undefined;
        if (handshake !== undefined)
        {
            neighbour.handshake = undefined;
            reply = await this.bot.handshakeReply(region, handshake);
            if (neighbour.region !== region)
            {
                throw new Error('Left before the handshake was answered');
            }
            if (!this.on && !going)
            {
                // Turned off meanwhile.
                neighbour.handshake = handshake;
                region.handshakeFlags = undefined;
                return;
            }
        }
        if (this.on && !neighbour.announced)
        {
            neighbour.leftAt = undefined;
            if (neighbour.hushed)
            {
                neighbour.hushed = undefined;
                this.throttle(region, this.bot.bandwidth);
            }
            this.announce(neighbour, region, true);
        }
        if (reply !== undefined)
        {
            region.circuit.sendMessage(reply, PacketFlags.Reliable);
        }
    }

    private watch(neighbour: Neighbour, region: Region): void
    {
        neighbour.disableSubscription = region.circuit.subscribeToMessages([Message.DisableSimulator], () =>
        {
            // Not while this message is still being handed out: the circuit goes with the region.
            setImmediate(() =>
            {
                if (neighbour.region === region && this.known.get(neighbour.handle.toString()) === neighbour)
                {
                    this.known.delete(neighbour.handle.toString());
                    this.disconnect(neighbour, false);
                }
            });
        });
    }

    private disconnect(neighbour: Neighbour, tell = true): void
    {
        const { region, announced } = neighbour;
        neighbour.disableSubscription?.unsubscribe();
        neighbour.disableSubscription = undefined;
        neighbour.region = undefined;
        neighbour.ready = undefined;
        neighbour.handshake = undefined;
        neighbour.leftAt = undefined;
        neighbour.hushed = undefined;
        neighbour.announced = false;
        if (region === undefined)
        {
            return;
        }
        if (announced)
        {
            this.announce(neighbour, region, false);
        }
        if (tell)
        {
            this.closed.add(neighbour.handle.toString());
            region.circuit.sendClose();
        }
        region.clientCommands.shutdown();
        region.shutdown();
    }

    private announce(neighbour: Neighbour, region: Region, connected: boolean): void
    {
        neighbour.announced = connected;
        const event = new NeighbourRegionEvent();
        event.region = region;
        event.connected = connected;
        this.bot.clientEvents.onNeighbourRegion.next(event);
    }

    /**
     * While off: a region left a while ago is asked to stop sending; and the bot may have come near
     * another border.
     */
    private quieten(now = Date.now()): void
    {
        if (this.on)
        {
            return;
        }
        for (const neighbour of this.known.values())
        {
            if (neighbour.region !== undefined && neighbour.leftAt !== undefined && now - neighbour.leftAt > LEFT_MS)
            {
                this.hush(neighbour, neighbour.region);
            }
            this.settle(neighbour);
        }
    }

    private dropSilent(): void
    {
        const now = Date.now();
        for (const [key, neighbour] of this.known)
        {
            if (neighbour.region === undefined)
            {
                continue;
            }
            const { received } = neighbour.region.circuit.packetStats();
            if (received !== neighbour.received)
            {
                neighbour.received = received;
                neighbour.heardAt = now;
            }
            else if (now - neighbour.heardAt > SILENT_MS)
            {
                this.known.delete(key);
                this.disconnect(neighbour);
            }
        }
    }
}
