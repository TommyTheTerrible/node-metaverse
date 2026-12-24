import { describe, expect, it, vi } from 'vitest';
import { AssetType } from '../enums/AssetType';
import { InventoryType } from '../enums/InventoryType';
import { PermissionMask } from '../enums/PermissionMask';
import type { IUploadPermissions } from './interfaces/IUploadPermissions';
import { InventoryFolder } from './InventoryFolder';
import { LLMesh } from './public/LLMesh';
import { UUID } from './UUID';

vi.mock('./Logger', () => ({ Logger: { Info: (): void => undefined } }));

/** Uploads to a stand-in for the capabilities, and gives what was asked of NewFileAgentInventory. */
async function asked(upload: (folder: InventoryFolder) => Promise<unknown>): Promise<Record<string, unknown>>
{
    const item = { itemID: UUID.random() };
    const capsPostXML = vi.fn(async() => Promise.resolve({ state: 'upload', uploader: 'http://uploader', upload_price: 10 }));
    const done = { new_inventory_item: item.itemID.toString(), new_asset: UUID.random().toString() };
    const agent = {
        agentID: UUID.random(),
        inventory: {
            fetchInventoryItem: async() => Promise.resolve(item),
            findFolderForType: () => UUID.random(),
            itemsByID: new Map()
        },
        currentRegion: {
            getUploadCost: async() => Promise.resolve(10),
            caps: { capsPostXML, capsRequestUpload: async() => Promise.resolve(done), capsPerformXMLPost: async() => Promise.resolve(done) }
        }
    };
    const folder = Object.create(InventoryFolder.prototype) as InventoryFolder;
    Object.assign(folder, { agent, folderID: UUID.random(), items: [] });
    await upload(folder);
    const [cap, body] = capsPostXML.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(cap).toBe('NewFileAgentInventory');
    return body;
}

const texture = async(permissions?: IUploadPermissions): Promise<Record<string, unknown>> =>
    asked(async(f) => f.uploadAsset(AssetType.Texture, InventoryType.Texture, Buffer.from([1]), 'a', 'b', undefined, permissions));

describe('upload permissions', () =>
{
    it('gives everyone and the group no rights on a texture', async() =>
    {
        expect(await texture()).toMatchObject({ everyone_mask: 0, group_mask: 0, next_owner_mask: PermissionMask.Transfer | PermissionMask.Move });
    });

    it('sends the permissions asked for', async() =>
    {
        const nextOwner = PermissionMask.Copy | PermissionMask.Move;
        expect(await texture({ everyone: PermissionMask.Copy, nextOwner })).toMatchObject({ everyone_mask: PermissionMask.Copy, group_mask: 0, next_owner_mask: nextOwner });
    });

    it('gives everyone and the group no rights on a mesh', async() =>
    {
        const decoded = vi.spyOn(LLMesh, 'from').mockResolvedValue({ lodLevels: { high_lod: [{}] } } as unknown as LLMesh);
        const body = await asked(async(f) => f.uploadMesh('a', 'b', Buffer.from([1]), async() => Promise.resolve(true)));
        decoded.mockRestore();
        expect(body).toMatchObject({ everyone_mask: 0, group_mask: 0, next_owner_mask: PermissionMask.Transfer | PermissionMask.Move });
    });
});
