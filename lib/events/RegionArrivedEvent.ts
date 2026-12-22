import type { Vector3 } from '../classes/Vector3';

/**
 * A teleport has finished. For another region, Bot.currentRegion is the new one and its
 * handshake is complete (handle, name, terrain settings).
 */
export class RegionArrivedEvent
{
    /** A teleport within the region we were already in. */
    public local: boolean;
    /** Where the simulator put us, in region coordinates. */
    public position?: Vector3;
    /** The direction the simulator wants us to face. */
    public lookAt?: Vector3;
}
