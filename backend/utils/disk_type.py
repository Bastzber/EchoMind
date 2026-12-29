# -*- coding: utf-8 -*-
"""判断一个路径所在的卷是不是机械盘（Windows）。"""

import ctypes
import os
import sys


def is_spinning_disk(path) -> bool:
    """返回 True 表示该路径所在卷是机械盘；非 Windows / 查询失败返回 False。

    用 IOCTL_STORAGE_QUERY_PROPERTY / StorageDeviceSeekPenaltyProperty 查询，
    标准用户权限即可，不需要管理员。"""
    if sys.platform != "win32":
        return False
    try:
        from ctypes import wintypes

        drive = os.path.splitdrive(os.path.abspath(str(path)))[0]
        if not drive or not drive.endswith(":"):
            return False
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateFileW.restype = wintypes.HANDLE
        kernel32.CreateFileW.argtypes = [
            wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
            wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
        ]
        handle = kernel32.CreateFileW(
            "\\\\.\\" + drive, 0, 3, None, 3, 0, None
        )
        if not handle or handle == wintypes.HANDLE(-1).value:
            return False
        try:
            class StoragePropertyQuery(ctypes.Structure):
                _fields_ = [
                    ("PropertyId", wintypes.DWORD),
                    ("QueryType", wintypes.DWORD),
                    ("AdditionalParameters", ctypes.c_ubyte * 1),
                ]

            class DeviceSeekPenaltyDescriptor(ctypes.Structure):
                _fields_ = [
                    ("Version", wintypes.DWORD),
                    ("IncursSeekPenalty", wintypes.BOOLEAN),
                ]

            query = StoragePropertyQuery()
            query.PropertyId = 7  # StorageDeviceSeekPenaltyProperty
            query.QueryType = 0  # PropertyStandardQuery
            descriptor = DeviceSeekPenaltyDescriptor()
            returned = wintypes.DWORD(0)
            kernel32.DeviceIoControl.argtypes = [
                wintypes.HANDLE, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD,
                wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID,
            ]
            ok = kernel32.DeviceIoControl(
                handle, 0x002D1400, ctypes.byref(query), ctypes.sizeof(query),
                ctypes.byref(descriptor), ctypes.sizeof(descriptor),
                ctypes.byref(returned), None,
            )
            if not ok or returned.value < 8:
                return False
            return bool(descriptor.IncursSeekPenalty)
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return False
