import type * as Long from 'long';
import type { Subscription } from 'rxjs';
import type { Bot } from '../Bot';
import { Message } from '../enums/Message';
import { PacketFlags } from '../enums/PacketFlags';
import type { AgentCommunicationEvent, SimulatorEnabledEvent } from '../events/NeighbourEvents';
import { NeighbourRegionEvent } from '../events/NeighbourEvents';
import { ClientCommands } from './ClientCommands';
import type { RegionHandshakeMessage } from './messages/RegionHandshake';
import { Region } from './Region';

/** A neighbour that has sent nothing for this long is gone (the viewer gives a circuit 100 s). */
const SILENT_MS = 100000;
const CHECK_MS = 5000;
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
    /** The region's handshake is answered (rejects when it couldn't be reached). */
    ready?: Promise<void>;
    announced: boolean;
    disableSubscription?: Subscription;
    received: number;
    heardAt: number;
}

/**
 * The regions around the bot's (BotOptionFlags.Neighbours). The simulator says which there
 * are; with `setOn(true)` the bot connects to them as the viewer does (a child agent), and
 * each has its own Region, with its circuit, objects, terrain and commands. When the bot
 * crosses a border, the region it goes to is taken from here and the one it leaves is added.
 */
export class Neighbours
{
    private readonly known = new Map<string, Neighbour>();
    private readonly subscriptions: Subscription[];
    private readonly timer: NodeJS.Timeout;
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

    public get isOn(): boolean
    {
        return this.on;
    }

    /** Connect to the regions around the bot's, or leave them. Those we are told of while off are remembered. */
    public setOn(on: boolean): void
    {
        if (this.on === on)
        {
            return;
        }
        this.on = on;
        for (const neighbour of this.known.values())
        {
            if (on)
            {
                this.connect(neighbour);
            }
            else
            {
                this.disconnect(neighbour);
            }
        }
    }

    /**
     * The region of a simulator the bot goes to, connected if it can be, and no longer a
     * neighbour. Undefined when we have no connection to it.
     */
    public async take(ip: string, port: number): Promise<Region | undefined>
    {
        const neighbour = this.find(ip, port);
        if (neighbour?.region === undefined)
        {
            return undefined;
        }
        try
        {
            await neighbour.ready;
        }
        catch (_e: unknown)
        {
            return undefined;
        }
        const region = neighbour.region as Region | undefined;
        if (region === undefined || this.known.get(neighbour.handle.toString()) !== neighbour)
        {
            return undefined;
        }
        neighbour.disableSubscription?.unsubscribe();
        this.known.delete(neighbour.handle.toString());
        return region;
    }

    /** The bot has left this region, over a border or by a teleport: it is a neighbour from now on, or is closed. */
    public adopt(region: Region): void
    {
        const { ipAddress: ip, port } = region.circuit;
        const neighbour: Neighbour = {
            handle: region.regionHandle, ip, port, region, ready: Promise.resolve(), announced: true, received: 0, heardAt: Date.now()
        };
        this.known.set(region.regionHandle.toString(), neighbour);
        this.watch(neighbour, region);
        if (!this.on || !this.inReach(neighbour))
        {
            this.disconnect(neighbour);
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
        }
    }

    public shutdown(): void
    {
        clearInterval(this.timer);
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
            handle: event.regionHandle, ip: event.simIP, port: event.simPort, announced: false, received: 0, heardAt: 0
        };
        this.known.set(key, neighbour);
        if (this.on)
        {
            this.connect(neighbour);
        }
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
        neighbour.ready = this.shakeHands(neighbour, region);
        neighbour.ready.catch((e: unknown) =>
        {
            if (neighbour.region === region)
            {
                console.error('No connection to a neighbouring region:', e);
                this.disconnect(neighbour);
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
        const handshake = await shaken;
        region.readHandshake(handshake);
        const reply = await this.bot.handshakeReply(region, handshake);
        if (neighbour.region !== region)
        {
            throw new Error('Left before the handshake was answered');
        }
        this.announce(neighbour, region, true);
        circuit.sendMessage(reply, PacketFlags.Reliable);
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
