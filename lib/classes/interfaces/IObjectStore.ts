import type { IObjectCacheRegion } from './IObjectCache';
import type { RBush3D } from 'rbush-3d/dist';
import type { UUID } from '../UUID';
import type { GameObject } from '../public/GameObject';
import type { GetObjectsOptions } from '../commands/RegionCommands';

export interface IObjectStore
{
    rtree?: RBush3D;
    /** The local ID of the bot's own avatar in this store's region; 0 while it isn't there. */
    readonly ownLocalID: number;
    /** Removes the bot's avatar if it was killed here and has come up in another region since. */
    dropLeftAvatar: () => void;
    populateChildren: (obj: GameObject) => void;
    getObjectsByParent: (parentID: number) => GameObject[];
    shutdown: () => void;
    getObjectsInArea: (minX: number, maxX: number, minY: number, maxY: number, minZ: number, maxZ: number) => GameObject[];
    getObjectByUUID: (fullID: UUID) => GameObject;
    getObjectByLocalID: (ID: number) => GameObject;
    getNumberOfObjects: () => number;
    getAllObjects: (options: GetObjectsOptions) => GameObject[];
    setPersist: (persist: boolean) => void;
    setObjectCache: (cache: IObjectCacheRegion | undefined) => void;
}
