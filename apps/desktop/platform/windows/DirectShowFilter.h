#pragma once

#include <windows.h>
#include <dshow.h>
#include <ks.h>
#include <ksmedia.h>

#include <atomic>
#include <cstdint>
#include <thread>
#include <vector>

#include "ShmReader.h"

namespace replika::vcam {

// {9B43E8A4-65F6-4D7E-A71F-84C5E7F0B201}
inline constexpr CLSID CLSID_ReplikaVirtualCamera = {
    0x9b43e8a4, 0x65f6, 0x4d7e, {0xa7, 0x1f, 0x84, 0xc5, 0xe7, 0xf0, 0xb2, 0x01}};

inline constexpr wchar_t kFriendlyCameraName[] = L"HD USB Camera";
inline constexpr wchar_t kRegistryMarkerPath[] = L"SOFTWARE\\Replika\\VirtualCamera";
inline constexpr uint32_t kDefaultWidth = 1280;
inline constexpr uint32_t kDefaultHeight = 720;
inline constexpr uint32_t kDefaultFps = 30;

enum class OutputSubtype {
  Nv12,
  Yuy2,
};

class ReplikaSourcePin;

class ReplikaVirtualCameraFilter final : public IBaseFilter {
 public:
  ReplikaVirtualCameraFilter();
  ~ReplikaVirtualCameraFilter();

  // IUnknown
  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override;
  STDMETHODIMP_(ULONG) AddRef() override;
  STDMETHODIMP_(ULONG) Release() override;

  // IPersist
  STDMETHODIMP GetClassID(CLSID* pClassID) override;

  // IMediaFilter
  STDMETHODIMP Stop() override;
  STDMETHODIMP Pause() override;
  STDMETHODIMP Run(REFERENCE_TIME tStart) override;
  STDMETHODIMP GetState(DWORD dwMilliSecsTimeout, FILTER_STATE* State) override;
  STDMETHODIMP SetSyncSource(IReferenceClock* pClock) override;
  STDMETHODIMP GetSyncSource(IReferenceClock** pClock) override;

  // IBaseFilter
  STDMETHODIMP EnumPins(IEnumPins** ppEnum) override;
  STDMETHODIMP FindPin(LPCWSTR Id, IPin** ppPin) override;
  STDMETHODIMP QueryFilterInfo(FILTER_INFO* pInfo) override;
  STDMETHODIMP JoinFilterGraph(IFilterGraph* pGraph, LPCWSTR pName) override;
  STDMETHODIMP QueryVendorInfo(LPWSTR* pVendorInfo) override;

  FILTER_STATE State() const noexcept { return state_; }
  IFilterGraph* Graph() const noexcept { return graph_; }

 private:
  std::atomic<ULONG> ref_count_{1};
  FILTER_STATE state_ = State_Stopped;
  IFilterGraph* graph_ = nullptr;
  IReferenceClock* clock_ = nullptr;
  wchar_t filter_name_[128] = L"HD USB Camera";
  ReplikaSourcePin* pin_ = nullptr;
};

class ReplikaSourcePin final : public IPin, public IAMStreamConfig, public IKsPropertySet {
 public:
  explicit ReplikaSourcePin(ReplikaVirtualCameraFilter* filter);
  ~ReplikaSourcePin();

  void StartStreaming();
  void StopStreaming();

  // IUnknown
  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override;
  STDMETHODIMP_(ULONG) AddRef() override;
  STDMETHODIMP_(ULONG) Release() override;

  // IPin
  STDMETHODIMP Connect(IPin* pReceivePin, const AM_MEDIA_TYPE* pmt) override;
  STDMETHODIMP ReceiveConnection(IPin* pConnector, const AM_MEDIA_TYPE* pmt) override;
  STDMETHODIMP Disconnect() override;
  STDMETHODIMP ConnectedTo(IPin** pPin) override;
  STDMETHODIMP ConnectionMediaType(AM_MEDIA_TYPE* pmt) override;
  STDMETHODIMP QueryPinInfo(PIN_INFO* pInfo) override;
  STDMETHODIMP QueryDirection(PIN_DIRECTION* pPinDir) override;
  STDMETHODIMP QueryId(LPWSTR* Id) override;
  STDMETHODIMP QueryAccept(const AM_MEDIA_TYPE* pmt) override;
  STDMETHODIMP EnumMediaTypes(IEnumMediaTypes** ppEnum) override;
  STDMETHODIMP QueryInternalConnections(IPin** apPin, ULONG* nPin) override;
  STDMETHODIMP EndOfStream() override;
  STDMETHODIMP BeginFlush() override;
  STDMETHODIMP EndFlush() override;
  STDMETHODIMP NewSegment(REFERENCE_TIME tStart, REFERENCE_TIME tStop, double dRate) override;

  // IAMStreamConfig
  STDMETHODIMP SetFormat(AM_MEDIA_TYPE* pmt) override;
  STDMETHODIMP GetFormat(AM_MEDIA_TYPE** ppmt) override;
  STDMETHODIMP GetNumberOfCapabilities(int* piCount, int* piSize) override;
  STDMETHODIMP GetStreamCaps(int iIndex, AM_MEDIA_TYPE** ppmt, BYTE* pSCC) override;

  // IKsPropertySet
  STDMETHODIMP Set(REFGUID guidPropSet, DWORD dwPropID, LPVOID pInstanceData, DWORD cbInstanceData, LPVOID pPropData, DWORD cbPropData) override;
  STDMETHODIMP Get(REFGUID guidPropSet, DWORD dwPropID, LPVOID pInstanceData, DWORD cbInstanceData, LPVOID pPropData, DWORD cbPropData, DWORD* pcbReturned) override;
  STDMETHODIMP QuerySupported(REFGUID guidPropSet, DWORD dwPropID, DWORD* pTypeSupport) override;

 private:
  void BuildMediaType(AM_MEDIA_TYPE* pmt, OutputSubtype subtype) const;
  void StreamLoop();

  std::atomic<ULONG> ref_count_{1};
  ReplikaVirtualCameraFilter* filter_ = nullptr;
  IPin* connected_pin_ = nullptr;
  IMemInputPin* mem_input_pin_ = nullptr;
  IMemAllocator* allocator_ = nullptr;
  OutputSubtype active_subtype_ = OutputSubtype::Nv12;
  uint32_t width_ = kDefaultWidth;
  uint32_t height_ = kDefaultHeight;
  uint32_t fps_ = kDefaultFps;
  std::atomic<bool> streaming_{false};
  std::thread worker_;
  ShmReader shm_;
};

} // namespace replika::vcam
