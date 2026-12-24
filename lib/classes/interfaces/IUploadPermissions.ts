import { PermissionMask } from '../../enums/PermissionMask';

/** What others may do with an uploaded item; what is left out is as in DEFAULT_UPLOAD_PERMISSIONS. */
export interface IUploadPermissions
{
    everyone?: PermissionMask;
    group?: PermissionMask;
    nextOwner?: PermissionMask;
}

/** Nothing for everyone and the group; the next owner may only pass it on, as in the viewer. */
export const DEFAULT_UPLOAD_PERMISSIONS: Required<IUploadPermissions> = {
    everyone: PermissionMask.None,
    group: PermissionMask.None,
    nextOwner: PermissionMask.Transfer | PermissionMask.Move
};
