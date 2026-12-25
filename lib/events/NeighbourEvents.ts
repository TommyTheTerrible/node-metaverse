import type * as Long from 'long';
import type { Region } from '../classes/Region';
import type { Vector3 } from '../classes/Vector3';

/** A simulator that is ready for us, in a region around the bot's. */
export class SimulatorEnabledEvent
{
    public regionHandle: Long;
    public simIP: string;
    public simPort: number;
}

/** The seed capability of a simulator around the bot's. */
export class AgentCommunicationEvent
{
    public simIP: string;
    public simPort: number;
    public seedCapability: string;
}

/** The bot is at a border, and goes on in the region of this simulator. */
export class BorderReachedEvent
{
    public regionHandle: Long;
    public simIP: string;
    public simPort: number;
    public seedCapability: string;
    /** Where it is in the new region, and the way it looks, if the simulator said. */
    public position?: Vector3;
    public lookAt?: Vector3;
}

/** A region around the bot's: connected (its name, handle and terrain settings are known), or gone. */
export class NeighbourRegionEvent
{
    public region: Region;
    public connected: boolean;
}

/**
 * The bot has crossed a border without a teleport. The region it came from is one of its
 * neighbours now, unless Neighbours are off: then it is closed after this event.
 */
export class RegionCrossedEvent
{
    public from: Region;
    public region: Region;
    /** Where the simulator put us in the new region. */
    public position?: Vector3;
    public lookAt?: Vector3;
}
