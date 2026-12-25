import { LoginHandler } from './LoginHandler';
import type { LoginResponse } from './classes/LoginResponse';
import type { LoginParameters } from './classes/LoginParameters';
import type { Agent } from './classes/Agent';
import { PacketFlags } from './enums/PacketFlags';
import { UseCircuitCodeMessage } from './classes/messages/UseCircuitCode';
import { CompleteAgentMovementMessage } from './classes/messages/CompleteAgentMovement';
import { Message } from './enums/Message';
import type { Packet } from './classes/Packet';
import { Region } from './classes/Region';
import { Neighbours } from './classes/Neighbours';
import type { BorderReachedEvent } from './events/NeighbourEvents';
import { RegionCrossedEvent } from './events/NeighbourEvents';
import { LogoutRequestMessage } from './classes/messages/LogoutRequest';
import { Utils } from './classes/Utils';
import { RegionHandshakeReplyMessage } from './classes/messages/RegionHandshakeReply';
import { RegionProtocolFlags } from './enums/RegionProtocolFlags';
import { AgentDataUpdateRequestMessage } from './classes/messages/AgentDataUpdateRequest';
import type { TeleportProgressMessage } from './classes/messages/TeleportProgress';
import type { TeleportLocalMessage } from './classes/messages/TeleportLocal';
import { TeleportEvent } from './events/TeleportEvent';
import { RegionArrivedEvent } from './events/RegionArrivedEvent';
import { ClientEvents } from './classes/ClientEvents';
import { TeleportEventType } from './enums/TeleportEventType';
import { ClientCommands } from './classes/ClientCommands';
import { DisconnectEvent } from './events/DisconnectEvent';
import type { KickUserMessage } from './classes/messages/KickUser';
import { StartPingCheckMessage } from './classes/messages/StartPingCheck';
import type { CompletePingCheckMessage } from './classes/messages/CompletePingCheck';
import { BotOptionFlags } from './enums/BotOptionFlags';
import { FilterResponse } from './enums/FilterResponse';
import type { LogoutReplyMessage } from './classes/messages/LogoutReply';
import type { EventQueueStateChangeEvent } from './events/EventQueueStateChangeEvent';
import { UUID } from './classes/UUID';
import { Vector3 } from './classes/Vector3';
import type { RegionHandshakeMessage } from './classes/messages/RegionHandshake';
import type { AgentMovementCompleteMessage } from './classes/messages/AgentMovementComplete';
import type { Subscription } from 'rxjs';
import type { IObjectCache } from './classes/interfaces/IObjectCache';
import type { IThrottleShares } from './classes/interfaces/IThrottleShares';

export class Bot
{
    public clientEvents: ClientEvents;
    private stayRegion = '';
    private stayPosition = new Vector3();

    private readonly loginParams: LoginParameters;
    private ping: NodeJS.Timeout | null = null;
    private pingNumber = 0;
    private lastSuccessfulPing = 0;
    private circuitSubscription: Subscription | null = null;
    private readonly options: BotOptionFlags;
    private eventQueueRunning = false;
    private readonly eventQueueWaits = new Map<string,  {
        timer?: NodeJS.Timeout,
        resolve:  (value: (void | PromiseLike<void>)) => void
    }>();
    private stay = false;
    private _neighbours?: Neighbours;
    /** Taking the bot over a border. */
    private crossing = false;

    /**
     * An object cache (like the viewer's): when set, cache probes from the sim are
     * answered from it and only missing or changed objects are requested.
     */
    public objectCache?: IObjectCache;

    /** The bandwidth asked of each sim, in bits per second (AgentThrottle). */
    public bandwidth = 1536000;

    /** How `bandwidth` is split between the sim's channels (DEFAULT_THROTTLE_SHARES when not set). */
    public bandwidthShares?: IThrottleShares;

    private _agent?: Agent;
    private _currentRegion?: Region;
    private _clientCommands?: ClientCommands;

    /** The regions around the bot's, while logged in with BotOptionFlags.Neighbours. */
    public get neighbours(): Neighbours | undefined
    {
        return this._neighbours;
    }

    public get currentRegion(): Region
    {
        if (this._currentRegion === undefined)
        {
            throw new Error('Internal error - currentRegion is undefined');
        }
        return this._currentRegion;
    }

    public get agent(): Agent
    {
        if (this._agent === undefined)
        {
            throw new Error('Internal error - agent is undefined');
        }
        return this._agent;
    }

    public get clientCommands(): ClientCommands
    {
        if (this._clientCommands === undefined)
        {
            throw new Error('Internal error - clientCommands is undefined');
        }
        return this._clientCommands;
    }

    public get loginParameters(): LoginParameters
    {
        return this.loginParams;
    }

    public constructor(login: LoginParameters, options: BotOptionFlags)
    {
        this.clientEvents = new ClientEvents();
        this.loginParams = login;
        this.options = options;

        this.clientEvents.onBorderReached.subscribe((evt: BorderReachedEvent) =>
        {
            this.crossBorder(evt).catch((e: unknown) =>
            {
                console.error('The region crossing failed', e);
                if (this._agent !== undefined && this._currentRegion !== undefined)
                {
                    this.kicked('The next region did not take us in');
                }
            });
        });

        this.clientEvents.onEventQueueStateChange.subscribe((evt: EventQueueStateChangeEvent) =>
        {
            this.eventQueueRunning = evt.active;
            for (const waitID of this.eventQueueWaits.keys())
            {
                try
                {
                    const wait = this.eventQueueWaits.get(waitID);
                    if (wait !== undefined)
                    {
                        clearTimeout(wait.timer);
                        wait.resolve();
                        this.eventQueueWaits.delete(waitID);
                    }
                }
                catch (_ignore: unknown)
                {
                    //Nothing
                }
            }
        });
    }

    public stayPut(stay: boolean, regionName?: string, position?: Vector3): void
    {
        this.stay = stay;
        if (regionName !== undefined)
        {
            this.stayRegion = regionName;
            if (position !== undefined)
            {
                this.stayPosition = position;
            }
        }
    }

    public getCurrentRegion(): Region
    {
        return this.currentRegion;
    }

    public async login(): Promise<LoginResponse>
    {
        const loginHandler = new LoginHandler(this.clientEvents, this.options);
        const response: LoginResponse = await loginHandler.Login(this.loginParams);
        this._currentRegion = response.region;
        this._agent = response.agent;
        this._clientCommands = new ClientCommands(response.region, response.agent, this);
        this.currentRegion.clientCommands = this._clientCommands;
        if (this.options & BotOptionFlags.Neighbours)
        {
            this._neighbours = new Neighbours(this);
        }
        return response;
    }

    public async changeRegion(region: Region, requested: boolean): Promise<void>
    {
        const near = await this._neighbours?.take(region.circuit.ipAddress, region.circuit.port);
        if (near !== undefined)
        {
            // We are connected to it already.
            const seed = region.seedCapability;
            region.shutdown();
            if (seed !== undefined)
            {
                near.setSeedCapability(seed);
            }
            await this.enterNeighbour(near, requested);
            return;
        }
        this.closeCircuit();
        this._currentRegion = region;
        this._clientCommands = new ClientCommands(this.currentRegion, this.agent, this);
        this._currentRegion.clientCommands = this._clientCommands;

        await this.connectToSim(requested, true);
        this._neighbours?.leaveFar();
    }

    /** A region on another simulator, for the bot to connect to. */
    public newRegion(ip: string, port: number): Region
    {
        const region = new Region(this.agent, this.clientEvents, this.options);
        const { circuit } = this.currentRegion;
        region.circuit.circuitCode = circuit.circuitCode;
        region.circuit.secureSessionID = circuit.secureSessionID;
        region.circuit.sessionID = circuit.sessionID;
        region.circuit.udpBlacklist = circuit.udpBlacklist;
        region.circuit.ipAddress = ip;
        region.circuit.port = port;
        return region;
    }

    /** Tells a simulator who the circuit to it belongs to: the first message on it. Returns its sequence number. */
    public useCircuit(region: Region): number
    {
        const { circuit } = region;
        this.answerHandshakes(region);
        const msg: UseCircuitCodeMessage = new UseCircuitCodeMessage();
        msg.CircuitCode = {
            SessionID: circuit.sessionID,
            ID: this.agent.agentID,
            Code: circuit.circuitCode
        };
        return circuit.sendMessage(msg, PacketFlags.Reliable);
    }

    /**
     * A simulator can shake hands more than once, such as when the bot comes in over a border
     * after being a child agent there. As the viewer, answer every time: it may send nothing
     * more until then. The first is answered where the connection is made.
     */
    private answerHandshakes(region: Region): void
    {
        region.circuit.subscribeToMessages([Message.RegionHandshake], ({ message }) =>
        {
            if (region.handshakeFlags === undefined)
            {
                return;
            }
            region.readHandshake(message as RegionHandshakeMessage);
            const reply = new RegionHandshakeReplyMessage();
            reply.AgentData = {
                AgentID: this.agent.agentID,
                SessionID: region.circuit.sessionID
            };
            reply.RegionInfo = {
                Flags: region.handshakeFlags
            };
            region.circuit.sendMessage(reply, PacketFlags.Reliable);
        });
    }

    /** The answer to a region's handshake, with its object cache opened. */
    public async handshakeReply(region: Region, handshakeMessage: RegionHandshakeMessage): Promise<RegionHandshakeReplyMessage>
    {
        const handshakeReply: RegionHandshakeReplyMessage = new RegionHandshakeReplyMessage();
        handshakeReply.AgentData = {
            AgentID: this.agent.agentID,
            SessionID: region.circuit.sessionID
        };
        let flags = RegionProtocolFlags.SelfAppearanceSupport | RegionProtocolFlags.AgentAppearanceService;
        if (this.objectCache)
        {
            let cache;
            try
            {
                cache = await this.objectCache.openRegion(
                    handshakeMessage.RegionInfo2.RegionID,
                    handshakeMessage.RegionInfo.CacheID,
                    Utils.BufferToStringSimple(handshakeMessage.RegionInfo.SimName)
                );
            }
            catch (e: unknown)
            {
                console.error('Object cache: could not open the region', e);
            }
            region.objects.setObjectCache(cache);
            if (cache?.size === 0)
            {
                // Nothing cached: the sim sends full updates instead of cache probes.
                flags |= RegionProtocolFlags.ObjectCacheEmpty;
            }
        }
        handshakeReply.RegionInfo = {
            Flags: flags
        };
        region.handshakeFlags = flags;
        return handshakeReply;
    }

    public async waitForEventQueue(timeout = 1000): Promise<void>
    {
        return new Promise((resolve, reject) =>
        {
            if (this.eventQueueRunning)
            {
                resolve();
            }
            else
            {
                const waitID = UUID.random().toString();
                const newWait: {
                    resolve: (value: (void | PromiseLike<void>)) => void,
                    timer?: NodeJS.Timeout
                } = {
                    'resolve': resolve
                };

                newWait.timer = setTimeout(() =>
                {
                    this.eventQueueWaits.delete(waitID);
                    reject(new Error('Timeout'));
                }, timeout);

                this.eventQueueWaits.set(waitID, newWait);
            }
        });
    }

    public async setInterestList(mode: '360' | 'default'): Promise<boolean>
    {
        const interestList = {
            mode
        };

        try
        {
            const result = await this.currentRegion.caps.capsPostXML('InterestList', interestList);
            if (typeof result !== 'object' || result === null)
            {
                throw new Error('Invalid response received');
            }
            const res = result as Record<string, unknown>;
            return res.mode === mode;
        }
        catch (e)
        {
            console.error('Error when setting interest list:');
            console.error(e);
            return false;
        }
    }

    public async close(): Promise<void>
    {
        const circuit = this.currentRegion.circuit;
        const msg: LogoutRequestMessage = new LogoutRequestMessage();
        msg.AgentData = {
            AgentID: this.agent.agentID,
            SessionID: circuit.sessionID
        };
        // Close down locally whether or not the simulator answers: without this, a
        // LogoutReply that didn't come (a busy simulator or a lost packet) threw
        // here and skipped the shutdown below, leaving the circuit and the event
        // queue running (reconnecting every 5 s). The simulator times the agent out.
        let replied = true;
        try
        {
            circuit.sendMessage(msg, PacketFlags.Reliable);
            await circuit.waitForMessage<LogoutReplyMessage>(Message.LogoutReply, 5000);
        }
        catch (_error: unknown)
        {
            replied = false;
        }
        this.stayRegion = '';
        this.stayPosition = new Vector3();
        this.closeNeighbours();
        this.closeCircuit();
        this.agent.shutdown();
        delete this._agent;
        this.disconnected(true, replied ? 'Logout completed' : 'Logged out (no reply from the simulator)');
    }

    public agentID(): UUID
    {
        return this.agent.agentID;
    }

    public async connectToSim(requested = false, regionChange = false): Promise<void>
    {
        if (!requested)
        {
            if (this.stay && this.stayRegion === '')
            {
                requested = true;
            }
        }

        this.agent.setCurrentRegion(this.currentRegion);
        const circuit = this.currentRegion.circuit;
        circuit.init();
        await circuit.waitForAck(this.useCircuit(this.currentRegion), 60000);

        this.completeMovement(this.currentRegion);

        let agentPosition: Vector3 | null = null;
        let regionName: string | null = null;
        const arrivedAt: { position?: Vector3, lookAt?: Vector3 } = {};

        const moved = circuit.waitForMessage<AgentMovementCompleteMessage>(Message.AgentMovementComplete, 60000).then((agentMovementMsg: AgentMovementCompleteMessage) =>
        {
            agentPosition = agentMovementMsg.Data.Position;
            arrivedAt.position = agentMovementMsg.Data.Position;
            arrivedAt.lookAt = agentMovementMsg.Data.LookAt;
            if (regionChange)
            {
                // Before the first AgentUpdate here, which would turn us back the way we faced before.
                this.agent.faceDirection(agentMovementMsg.Data.LookAt);
            }
            if (regionName !== null)
            {
                if (this.stayRegion === '' || requested)
                {
                    this.stayPut(this.stay, regionName, agentPosition);
                }
            }
        }).catch(() =>
        {
            console.error('Timed out waiting for AgentMovementComplete')
        });

        const handshakeMessage = await circuit.waitForMessage<RegionHandshakeMessage>(Message.RegionHandshake, 10000);

        const handshakeReply = await this.handshakeReply(this.currentRegion, handshakeMessage);

        // Before the handshake reply, which starts the sim sending the region: the throttle
        // (so the first flood comes at the bandwidth asked), and an AgentUpdate
        // with our position and draw distance. Otherwise the sim builds its first interest
        // list from a default camera (Far 1 m, somewhere else), and child prims of linksets
        // can go missing for good (BUG-233107: sending the AgentUpdate first, before the
        // reply, stopped it).
        // Sent at once; its ack isn't waited for, in case the sim holds it until the reply.
        this._clientCommands?.network.setBandwidth(this.bandwidth, this.bandwidthShares).catch((e: unknown) =>
        {
            console.error('AgentThrottle not acknowledged', e);
        });
        // Set Agent.cameraFar (the draw distance) before connecting. AgentMovementComplete
        // normally comes with the handshake; not waited for long if it doesn't.
        await Promise.race([moved, new Promise((resolve) => setTimeout(resolve, 2000))]);
        if (arrivedAt.position !== undefined)
        {
            this.agent.cameraCenter = arrivedAt.position;
        }
        this.agent.sendAgentUpdate();

        await circuit.waitForAck(circuit.sendMessage(handshakeReply, PacketFlags.Reliable), 10000);

        // Region.handshake needs two more round trips (RegionInfo, MapBlockReply) before the
        // region's handle and details are set: awaited below, before connectToSim returns.
        const arrived = this.currentRegion.handshake(handshakeMessage).then(() =>
        {
            regionName = this.currentRegion.regionName;
            console.log('Arrived in region: ' + regionName);
            if (agentPosition !== null)
            {
                if (this.stayRegion === '' || requested)
                {
                    this.stayPut(this.stay, regionName, agentPosition);
                }
            }
            if (regionChange)
            {
                this.arrived(false, arrivedAt.position, arrivedAt.lookAt);
            }
        }).catch((error: unknown) =>
        {
            console.error('Timed out getting handshake');
            console.error(error);
        });

        const agentRequest = new AgentDataUpdateRequestMessage();
        agentRequest.AgentData = {
            AgentID: this.agent.agentID,
            SessionID: circuit.sessionID
        };
        circuit.sendMessage(agentRequest, PacketFlags.Reliable);
        try
        {
            await this.agent.setInitialAppearance();
        }
        catch (error: unknown)
        {
            if (!regionChange)
            {
                throw error;
            }
            // We are in the new region and have our appearance already: carry on.
            console.error('No wearables from the new region', error);
        }
        await arrived;
        this.agent.circuitActive();
        this.watchCircuit();
    }

    /** We are in this region now, as its simulator was told by the one before. */
    private completeMovement(region: Region): void
    {
        const agentMovement: CompleteAgentMovementMessage = new CompleteAgentMovementMessage();
        agentMovement.AgentData = {
            AgentID: this.agent.agentID,
            SessionID: region.circuit.sessionID,
            CircuitCode: region.circuit.circuitCode
        };
        region.circuit.sendMessage(agentMovement, PacketFlags.Reliable);
    }

    /** The simulator hands us over at a border, to a region we are usually connected to already. */
    private async crossBorder(to: BorderReachedEvent): Promise<void>
    {
        if (this._agent === undefined || this._currentRegion === undefined || this.crossing)
        {
            return;
        }
        this.crossing = true;
        try
        {
            const from = this._currentRegion;
            let region = await this._neighbours?.take(to.simIP, to.simPort);
            if (region === undefined)
            {
                // Neighbours are off, or it couldn't be reached before.
                region = this.newRegion(to.simIP, to.simPort);
                region.regionHandle = to.regionHandle;
                region.clientCommands = new ClientCommands(region, this.agent, this, this.clientCommands);
                region.activateCaps(to.seedCapability);
                region.circuit.init();
                const shaken = region.circuit.waitForMessage<RegionHandshakeMessage>(Message.RegionHandshake, 60000);
                const arrived = region.circuit.waitForMessage<AgentMovementCompleteMessage>(Message.AgentMovementComplete, 60000);
                arrived.catch((_e: unknown) =>
                {
                    // (Awaited below, unless the handshake fails first.)
                });
                await region.circuit.waitForAck(this.useCircuit(region), 60000);
                this.completeMovement(region);
                const handshake = await shaken;
                region.readHandshake(handshake);
                region.circuit.sendMessage(await this.handshakeReply(region, handshake), PacketFlags.Reliable);
                this.crossed(from, region, await arrived);
                return;
            }
            region.setSeedCapability(to.seedCapability);
            this.crossed(from, region, await this.moveInto(region));
        }
        finally
        {
            this.crossing = false;
        }
    }

    /** Moves our agent into a region we are connected to. */
    private async moveInto(region: Region): Promise<AgentMovementCompleteMessage>
    {
        const arrived = region.circuit.waitForMessage<AgentMovementCompleteMessage>(Message.AgentMovementComplete, 60000);
        this.completeMovement(region);
        return arrived;
    }

    private crossed(from: Region, region: Region, arrived: AgentMovementCompleteMessage): void
    {
        if (this._currentRegion !== from)
        {
            // Kicked, logged out or teleported meanwhile.
            region.clientCommands.shutdown();
            region.shutdown();
            return;
        }
        this.makeCurrent(region);
        const event = new RegionCrossedEvent();
        event.from = from;
        event.region = region;
        event.position = arrived.Data.Position;
        event.lookAt = arrived.Data.LookAt;
        console.log('Crossed into region: ' + region.regionName);
        this.clientEvents.onRegionCrossed.next(event);
        this.leaveBehind(from);
    }

    /** A teleport to a region we are connected to already. */
    private async enterNeighbour(region: Region, requested: boolean): Promise<void>
    {
        const from = this.currentRegion;
        const arrived = await this.moveInto(region);
        if (this._currentRegion !== from)
        {
            return;
        }
        this.makeCurrent(region);
        this.agent.faceDirection(arrived.Data.LookAt);
        if (this.stayRegion === '' || requested)
        {
            this.stayPut(this.stay, region.regionName, arrived.Data.Position);
        }
        this.leaveBehind(from);
        this.arrived(false, arrived.Data.Position, arrived.Data.LookAt);
    }

    /** The region the bot was in is a neighbour now, or closed. */
    private leaveBehind(from: Region): void
    {
        if (this._neighbours === undefined)
        {
            from.clientCommands.shutdown();
            from.shutdown();
            return;
        }
        this._neighbours.adopt(from);
        from.objects.dropLeftAvatar();
        this._neighbours.leaveFar();
    }

    /** The bot is in this region, connected to before: what was bound to the last one follows. */
    private makeCurrent(region: Region): void
    {
        const from = this.currentRegion;
        this.unwatchCircuit();
        this._currentRegion = region;
        this._clientCommands = region.clientCommands;
        // The camera stays where it is in the world.
        const { cameraCenter } = this.agent;
        const x = from.regionHandle.getHighBitsUnsigned() - region.regionHandle.getHighBitsUnsigned();
        const y = from.regionHandle.getLowBitsUnsigned() - region.regionHandle.getLowBitsUnsigned();
        this.agent.cameraCenter = new Vector3([cameraCenter.x + x, cameraCenter.y + y, cameraCenter.z]);
        this.agent.setCurrentRegion(region);
        this.eventQueueRunning = Boolean((region.caps as unknown as { eventQueueClient?: unknown } | undefined)?.eventQueueClient);
        this.clientCommands.network.setBandwidth(this.bandwidth, this.bandwidthShares).catch((e: unknown) =>
        {
            console.error('AgentThrottle not acknowledged', e);
        });
        // The first one here has to arrive, as the viewer's.
        this.agent.sendAgentUpdate(PacketFlags.Reliable);
        this.watchCircuit();
        region.requestDetails().catch((e: unknown) =>
        {
            console.error('No details of the region', e);
        });
    }

    /** Pings the simulator of the region the bot is in, and follows its teleports. */
    private watchCircuit(): void
    {
        const { circuit } = this.currentRegion;
        this.lastSuccessfulPing = new Date().getTime();

        this.ping = setInterval(() => {
            (async(): Promise<void> =>
            {
                const now = new Date().getTime();
                if (now - this.lastSuccessfulPing > 120 * 1000)
                {
                    if (this.ping !== null)
                    {
                        clearInterval(this.ping);
                        this.ping = null;
                        this.disconnected(false, 'Disconnected from the simulator');
                    }
                    return;
                }

                this.pingNumber++;
                if (this.pingNumber % 12 === 0 && this.stay)
                {
                    if (this.currentRegion.regionName.toLowerCase() !== this.stayRegion.toLowerCase())
                    {
                        console.log('Stay Put: Attempting to teleport to ' + this.stayRegion);
                        if (this.stayPosition === undefined)
                        {
                            this.stayPosition = new Vector3([128, 128, 20]);
                        }
                        this.clientCommands.teleport.teleportTo(this.stayRegion, this.stayPosition, this.stayPosition).then(() =>
                        {
                            console.log('I found my way home.');
                        }).catch(() =>
                        {
                            console.log('Cannot teleport home right now.');
                        });
                    }
                }
                if (this.pingNumber > 255)
                {
                    this.pingNumber = 0;
                }
                const ping = new StartPingCheckMessage();
                ping.PingID = {
                    PingID: this.pingNumber,
                    OldestUnacked: this.currentRegion.circuit.getOldestUnacked()
                };
                circuit.sendMessage(ping, PacketFlags.Reliable);

                await circuit.waitForMessage<CompletePingCheckMessage>(Message.CompletePingCheck, 10000, ((pingData: {
                    pingID: number,
                    timeSent: number
                }, cpc: CompletePingCheckMessage): FilterResponse =>
                {
                    if (cpc.PingID.PingID === pingData.pingID)
                    {
                        this.lastSuccessfulPing = new Date().getTime();
                        const pingTime = this.lastSuccessfulPing - pingData.timeSent;
                        if (this.clientEvents !== null)
                        {
                            this.clientEvents.onCircuitLatency.next(pingTime);
                        }
                        return FilterResponse.Finish;
                    }
                    return FilterResponse.NoMatch;
                }).bind(this, {
                    pingID: this.pingNumber,
                    timeSent: new Date().getTime()
                }));

                if ((new Date().getTime() - this.lastSuccessfulPing) > 60000)
                {
                    // We're dead, jim
                    this.kicked('Circuit Timeout');
                }

            })().catch((_e: unknown) => { /*ignore*/ })
        }, 5000);

        this.circuitSubscription = circuit.subscribeToMessages(
            [
                Message.TeleportFailed,
                Message.TeleportFinish,
                Message.TeleportLocal,
                Message.TeleportStart,
                Message.TeleportProgress,
                Message.TeleportCancel,
                Message.KickUser
            ], (packet: Packet) =>
            {
                switch (packet.message.id)
                {
                    case Message.TeleportLocal:
                    {
                        const tpEvent = new TeleportEvent();
                        tpEvent.message = '';
                        tpEvent.eventType = TeleportEventType.TeleportCompleted;
                        tpEvent.simIP = 'local';
                        tpEvent.simPort = 0;
                        tpEvent.seedCapability = '';

                        if (this.clientEvents === null)
                        {
                            this.kicked('ClientEvents is null');
                        }

                        this.clientEvents.onTeleportEvent.next(tpEvent);

                        const local = packet.message as TeleportLocalMessage;
                        this.agent.faceDirection(local.Info.LookAt);
                        this.arrived(true, local.Info.Position, local.Info.LookAt);
                        break;
                    }
                    case Message.TeleportStart:
                    {
                        const tpEvent = new TeleportEvent();
                        tpEvent.message = '';
                        tpEvent.eventType = TeleportEventType.TeleportStarted;
                        tpEvent.simIP = '';
                        tpEvent.simPort = 0;
                        tpEvent.seedCapability = '';

                        if (this.clientEvents === null)
                        {
                            this.kicked('ClientEvents is null');
                        }

                        this.clientEvents.onTeleportEvent.next(tpEvent);
                        break;
                    }
                    case Message.TeleportProgress:
                    {
                        const teleportProgress = packet.message as TeleportProgressMessage;
                        const message = Utils.BufferToStringSimple(teleportProgress.Info.Message);

                        const tpEvent = new TeleportEvent();
                        tpEvent.message = message;
                        tpEvent.eventType = TeleportEventType.TeleportProgress;
                        tpEvent.simIP = '';
                        tpEvent.simPort = 0;
                        tpEvent.seedCapability = '';

                        if (this.clientEvents === null)
                        {
                            this.kicked('ClientEvents is null');
                        }

                        this.clientEvents.onTeleportEvent.next(tpEvent);
                        break;
                    }
                    case Message.KickUser:
                    {
                        const kickUser = packet.message as KickUserMessage;
                        this.kicked(Utils.BufferToStringSimple(kickUser.UserInfo.Reason));

                        break;
                    }
                    default:
                        break;
                }
            });
    }

    private arrived(local: boolean, position?: Vector3, lookAt?: Vector3): void
    {
        const event = new RegionArrivedEvent();
        event.local = local;
        event.position = position;
        event.lookAt = lookAt;
        this.clientEvents.onRegionArrived.next(event);
    }

    private closeCircuit(): void
    {
        this.unwatchCircuit();
        this.currentRegion.shutdown();
        delete this._currentRegion;

        this.clientCommands.shutdown();
        delete this._clientCommands;
    }

    private unwatchCircuit(): void
    {
        if (this.circuitSubscription !== null)
        {
            this.circuitSubscription.unsubscribe();
            this.circuitSubscription = null;
        }
        if (this.ping !== null)
        {
            clearInterval(this.ping);
            this.ping = null;
        }
    }

    private closeNeighbours(): void
    {
        this._neighbours?.shutdown();
        delete this._neighbours;
    }

    private kicked(message: string): void
    {
        this.closeNeighbours();
        this.closeCircuit();
        this.agent.shutdown();
        delete this._agent;
        this.disconnected(false, message);
    }

    private disconnected(requested: boolean, message: string): void
    {
        const disconnectEvent = new DisconnectEvent();
        disconnectEvent.requested = requested;
        disconnectEvent.message = message;
        if (this.clientEvents)
        {
            this.clientEvents.onDisconnected.next(disconnectEvent);
        }
    }
}
