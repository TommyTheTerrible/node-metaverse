import { Subject } from 'rxjs';
import { ClientEvents } from './ClientEvents';

/** What only the region the bot is in passes on to the bot's events; a neighbour's own have it too. */
const CURRENT_REGION_ONLY: ReadonlySet<keyof ClientEvents> = new Set<keyof ClientEvents>([
    'onTeleportEvent',
    'onBorderReached',
    'onEventQueueStateChange',
    'onPhysicsDataEvent',
    'onParcelPropertiesEvent',
    'onNewObjectEvent',
    'onObjectUpdatedEvent',
    'onObjectUpdatedTerseEvent',
    'onObjectKilledEvent',
    'onSelectedObjectEvent',
    'onObjectResolvedEvent',
    'onAvatarEnteredRegion',
    'onRegionTimeDilation',
    'onLandStatReplyEvent',
    'onSimStats',
    'onRegionRestart'
]);

/**
 * The events of one region, when the bot is connected to several (BotOptionFlags.Neighbours).
 * They are passed on to the bot's events: all of them while the bot is in the region, else
 * only what isn't about a region (chat, dialogs, inventory).
 */
export class RegionEvents extends ClientEvents
{
    public constructor(session: ClientEvents, isCurrent: () => boolean)
    {
        super();
        for (const name of Object.keys(this) as (keyof ClientEvents)[])
        {
            const own = this[name] as unknown;
            if (!(own instanceof Subject))
            {
                continue;
            }
            const always = !CURRENT_REGION_ONLY.has(name);
            (own as Subject<unknown>).subscribe((event: unknown) =>
            {
                if (always || isCurrent())
                {
                    (session[name] as unknown as Subject<unknown>).next(event);
                }
            });
        }
    }
}
