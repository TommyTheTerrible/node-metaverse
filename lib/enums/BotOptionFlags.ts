export enum BotOptionFlags
{
    None = 0,
    LiteObjectStore = 1,
    StoreMyAttachmentsOnly = 2,
    /** Ask for missing objects with RequestMultipleObjects only, as the viewer does: no ObjectSelect and ObjectDeselect with it. */
    NoSelectMissingObjects = 4,
    /** Don't select CreateSelected prims to get their properties. */
    NoSelectCreateSelected = 8,
    /** Add avatars' attachments to them without resolving each first (a select and deselect of its whole linkset for its properties). */
    NoResolveAttachments = 16,
    /**
     * Apply terse updates (ImprovedTerseObjectUpdate: position, rotation and velocity of moving
     * objects and avatars) with LiteObjectStore or StoreMyAttachmentsOnly, which skip them by
     * default. With StoreMyAttachmentsOnly they reach only what it keeps: avatars and the bot's
     * own attachments. The full store applies them without this flag.
     */
    TerseUpdates = 32,
    /** Skip terse updates in every store, the full store included. Overrides TerseUpdates. */
    NoTerseUpdates = 64,
    /**
     * Follow the bot across region borders, and connect to the regions around it when
     * Neighbours.setOn asks for it (Bot.neighbours). Each region then has its own
     * ClientEvents, which pass events on to the bot's (RegionEvents).
     */
    Neighbours = 128
}
